import { X509Certificate, constants, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  connect,
  createServer,
  type TLSSocket,
  type SecureContextOptions,
} from "node:tls";

/** Operator-provisioned trust and identity for one strict payment TLS hop. */
export interface StrictPaymentHop {
  profile: "cnsa-2.0";
  host: string;
  port: number;
  peerName: string;
  certFile: string;
  keyFile: string;
  caFile: string;
  crlFile: string;
}

export const MAX_PAYMENT_BYTES = 256 * 1024;
const group = "MLKEM1024";
const cipher = "TLS_AES_256_GCM_SHA384";
const deadlineMs = 15000;
const openssl = () => process.env.PAYMENT_OPENSSL ?? "openssl";

function credentials(hop: StrictPaymentHop): SecureContextOptions {
  if (
    hop.profile !== "cnsa-2.0" ||
    !hop.peerName ||
    hop.peerName.includes("*") ||
    !hop.host ||
    !Number.isInteger(hop.port) ||
    hop.port < 0 ||
    hop.port > 65535
  ) {
    throw new Error("Invalid strict payment hop configuration");
  }
  const ca = readFileSync(hop.caFile, "utf8");
  const cert = readFileSync(hop.certFile, "utf8");
  // This deployment profile uses one direct issuer per hop. A chain with an
  // intermediate needs its own status distribution and path validation policy.
  for (const pem of [ca, cert]) {
    const x509 = new X509Certificate(pem);
    if (
      pem.match(/-----BEGIN CERTIFICATE-----/g)?.length !== 1 ||
      x509.publicKey.asymmetricKeyType !== "ml-dsa-87"
    )
      throw new Error(
        "Strict payment requires one ML-DSA-87 certificate and a direct ML-DSA-87 trust anchor",
      );
  }
  return {
    ca,
    cert,
    key: readFileSync(hop.keyFile),
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ecdhCurve: group,
    ciphers: cipher,
    sigalgs: "mldsa87",
    secureOptions: constants.SSL_OP_NO_TICKET,
  };
}

async function verifyPeer(
  socket: TLSSocket,
  hop: StrictPaymentHop,
  purpose: "sslclient" | "sslserver",
) {
  const peer = socket.getPeerX509Certificate();
  const anchor = new X509Certificate(readFileSync(hop.caFile));
  if (
    !socket.authorized ||
    socket.isSessionReused() ||
    socket.getProtocol() !== "TLSv1.3" ||
    socket.getCipher().standardName !== cipher ||
    !peer ||
    peer.ca ||
    peer.publicKey.asymmetricKeyType !== "ml-dsa-87" ||
    !anchor.ca ||
    anchor.publicKey.asymmetricKeyType !== "ml-dsa-87" ||
    !peer.checkIssued(anchor) ||
    !peer.verify(anchor.publicKey) ||
    !peer.checkHost(hop.peerName, { subject: "never", wildcards: false })
  ) {
    throw new Error("Strict payment channel or peer identity refused");
  }
  // OpenSSL reads the current signed CRL on each payment, including on a
  // listener that was started before revocation. Missing and expired CRLs fail.
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      openssl(),
      [
        "verify",
        "-trusted",
        hop.caFile,
        "-no-CAfile",
        "-no-CApath",
        "-no-CAstore",
        "-verify_depth",
        "0",
        "-purpose",
        purpose,
        "-x509_strict",
        "-check_ss_sig",
        "-CRLfile",
        hop.crlFile,
        "-crl_check",
      ],
      { timeout: 4000, maxBuffer: 8192 },
      (error) => {
        if (error)
          reject(
            new Error("Strict certificate path or status refused", {
              cause: error,
            }),
          );
        else resolve();
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(peer.toString());
  });
  // A successful TLS 1.3 handshake with exactly one locally enabled group
  // establishes the group on runtimes without a negotiated-group accessor.
  const digest = (der: Buffer) =>
    createHash("sha384").update(der).digest("hex");
  console.info(
    JSON.stringify({
      event: "payment-tls",
      peer: hop.peerName,
      localAddress: socket.localAddress,
      localPort: socket.localPort,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      // The verifier opens this operator-provisioned status file for this
      // transaction. Atomic rotation can replace the contents at the same path.
      crlFile: hop.crlFile,
      purpose,
      runtime: process.version,
      openssl: process.versions.openssl,
      profile: hop.profile,
      protocol: socket.getProtocol(),
      group,
      cipher: socket.getCipher().standardName,
      peerSha384: digest(peer.raw),
      anchorSha384: digest(anchor.raw),
      status: "current-signed-crl",
    }),
  );
}

function encodeFrame(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length === 0 || body.length > MAX_PAYMENT_BYTES)
    throw new Error("Payment exceeds frame limit");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(body.length);
  return Buffer.concat([prefix, body]);
}

// Read exactly one length-prefixed JSON value. Stop reading as soon as the
// complete message arrives so the opposite direction can carry its receipt.
async function readFrame(socket: TLSSocket): Promise<unknown> {
  const header = Buffer.alloc(4);
  let headerBytes = 0;
  let body: Buffer | undefined;
  let bodyBytes = 0;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    let offset = 0;
    if (!body) {
      offset = bytes.copy(header, headerBytes, 0, 4 - headerBytes);
      headerBytes += offset;
      if (headerBytes < 4) continue;
      const length = header.readUInt32BE();
      if (!length || length > MAX_PAYMENT_BYTES)
        throw new Error("Invalid payment frame length");
      body = Buffer.alloc(length);
    }
    if (bodyBytes + bytes.length - offset > body.length)
      throw new Error("Unexpected trailing payment data");
    bodyBytes += bytes.copy(body, bodyBytes, offset);
    if (bodyBytes === body.length)
      return JSON.parse(body.toString("utf8")) as unknown;
  }
  throw new Error("Payment channel closed before complete frame");
}

function deadline(socket: TLSSocket) {
  const timer = setTimeout(
    () => socket.destroy(new Error("Payment channel deadline exceeded")),
    deadlineMs,
  );
  socket.once("close", () => clearTimeout(timer));
  socket.on("error", () => {
    /* socket errors are delivered to the pending operation */
  });
}

/** Send one framed JSON message after authenticating the enrolled strict peer. */
export async function sendStrictPayment(
  hop: StrictPaymentHop,
  envelope: unknown,
): Promise<unknown> {
  const frame = encodeFrame(envelope);
  const socket = connect({
    ...credentials(hop),
    host: hop.host,
    port: hop.port,
    servername: hop.peerName,
    rejectUnauthorized: true,
  });
  deadline(socket);
  try {
    await once(socket, "secureConnect");
    await verifyPeer(socket, hop, "sslserver");
    socket.write(frame);
    return await readFrame(socket);
  } finally {
    socket.destroy();
  }
}

/** Authenticate the peer and its current status before reading a payment frame. */
export async function startStrictPaymentReceiver(
  hop: StrictPaymentHop,
  receive: (envelope: unknown) => Promise<unknown>,
) {
  const server = createServer(
    {
      ...credentials(hop),
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: deadlineMs,
    },
    (socket) => {
      deadline(socket);
      void (async () => {
        try {
          await verifyPeer(socket, hop, "sslclient");
          const payload = await readFrame(socket);
          socket.end(encodeFrame(await receive(payload)));
        } catch (error) {
          console.warn(
            "Payment refused:",
            error instanceof Error ? error.message : "invalid payment",
          );
          socket.destroy();
        }
      })();
    },
  );
  server.listen(hop.port, hop.host);
  await once(server, "listening");
  return server;
}

/** Authenticate each hop independently before relaying a payment frame. */
export function startStrictPaymentIngress(
  inbound: StrictPaymentHop,
  outbound: StrictPaymentHop,
) {
  return startStrictPaymentReceiver(inbound, (envelope) =>
    sendStrictPayment(outbound, envelope),
  );
}
