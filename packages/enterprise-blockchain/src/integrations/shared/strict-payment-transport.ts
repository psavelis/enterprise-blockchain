import { X509Certificate, constants, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream, readFileSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  connect,
  createServer,
  type TLSSocket,
  type SecureContextOptions,
} from "node:tls";
import { requirePaymentTlsRuntime } from "./payment-tls-runtime.js";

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
  /** File containing the SHA-384 digest approved through the operator's trust channel. */
  crlSha384File: string;
  /** SHA-384 of the Node executable approved for this hop by the operator. */
  runtimeSha384: string;
  /** Independently approved OpenSSL CLI for certificate and revocation status. */
  certificateVerifier: Readonly<{ executable: string; sha384: string }>;
}

export const MAX_PAYMENT_BYTES = 256 * 1024;
const group = "MLKEM1024";
const cipher = "TLS_AES_256_GCM_SHA384";
const strictTls = {
  minVersion: "TLSv1.3",
  maxVersion: "TLSv1.3",
  ecdhCurve: group,
  ciphers: cipher,
  sigalgs: "mldsa87",
  secureOptions: constants.SSL_OP_NO_TICKET,
} satisfies SecureContextOptions;
const tlsCertificatePurposes = {
  sslclient: "1.3.6.1.5.5.7.3.2",
  sslserver: "1.3.6.1.5.5.7.3.1",
} as const;
type TlsCertificatePurpose = keyof typeof tlsCertificatePurposes;
const anyExtendedKeyUsage = "2.5.29.37.0";
const deadlineMs = 15000;
const refusalDiagnostics = new WeakMap<Error, string>();
let runtimeDigest: Promise<string> | undefined;

function paymentRefusal(message: string, options?: ErrorOptions): Error {
  const error = new Error(message, options);
  refusalDiagnostics.set(error, message);
  return error;
}

function sha384(bytes: Buffer) {
  return createHash("sha384").update(bytes).digest("hex");
}

async function verifyApprovedCrl(path: string, digest: string, issuer: string) {
  const approved = await readFile(path, "utf8");
  if (
    approved === digest ||
    approved === digest + "\n" ||
    approved === digest + "\r\n"
  )
    return;
  if (approved.trimStart().startsWith("{")) {
    let record: {
      version?: number;
      issuerSha384?: string;
      crlSha384?: string;
    };
    try {
      record = JSON.parse(approved) as typeof record;
    } catch {
      throw paymentRefusal("Invalid strict payment CRL approval");
    }
    if (
      record.version === 1 &&
      record.issuerSha384 === issuer &&
      record.crlSha384 === digest
    )
      return;
  }
  throw paymentRefusal(
    "Strict payment CRL does not match the independently approved SHA-384 digest",
  );
}

async function measureExecutableDigest(path: string) {
  const hash = createHash("sha384");
  const bytes = createReadStream(path) as AsyncIterable<Buffer>;
  for await (const chunk of bytes) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyRuntimeDigest(approved: string) {
  if (typeof approved !== "string" || !/^[0-9a-f]{96}$/.test(approved))
    throw paymentRefusal(
      "Strict payment TLS requires an approved Node executable SHA-384",
    );

  runtimeDigest ??= measureExecutableDigest(process.execPath).catch(
    (cause: unknown) => {
      runtimeDigest = undefined;
      throw paymentRefusal("Could not measure the strict payment TLS runtime", {
        cause,
      });
    },
  );
  if ((await runtimeDigest) !== approved)
    throw paymentRefusal(
      "Strict payment TLS runtime differs from the approved Node executable",
    );
}

async function verifyCertificateVerifier(
  verifier: StrictPaymentHop["certificateVerifier"],
) {
  const { executable, sha384: approved } = verifier;
  if (
    typeof executable !== "string" ||
    !isAbsolute(executable) ||
    typeof approved !== "string" ||
    !/^[0-9a-f]{96}$/.test(approved)
  ) {
    throw paymentRefusal(
      "Strict payment TLS requires an approved certificate verifier path and SHA-384",
    );
  }

  let path: string;
  let digest: string;
  try {
    path = await realpath(executable);
    if (!(await stat(path)).isFile())
      throw new Error("Certificate verifier must be a regular file");
    digest = await measureExecutableDigest(path);
  } catch (cause) {
    throw paymentRefusal("Could not measure the strict certificate verifier", {
      cause,
    });
  }
  if (digest !== approved)
    throw paymentRefusal(
      "Strict certificate verifier differs from the approved executable",
    );
  return path;
}

function requireTlsCertificatePurpose(
  certificate: X509Certificate,
  purpose: TlsCertificatePurpose,
) {
  const usages = certificate.keyUsage;
  if (
    !usages?.includes(tlsCertificatePurposes[purpose]) ||
    usages.includes(anyExtendedKeyUsage)
  ) {
    throw paymentRefusal(
      `Strict payment certificate requires an explicit ${purpose} extended key usage without anyExtendedKeyUsage`,
    );
  }
}

async function credentials(
  hop: StrictPaymentHop,
  purpose: TlsCertificatePurpose,
) {
  if (
    hop.profile !== "cnsa-2.0" ||
    !hop.peerName ||
    hop.peerName.includes("*") ||
    !hop.host ||
    !Number.isInteger(hop.port) ||
    hop.port < 0 ||
    hop.port > 65535
  ) {
    throw paymentRefusal("Invalid strict payment hop configuration");
  }
  if (typeof hop.crlSha384File !== "string" || !hop.crlSha384File)
    throw paymentRefusal("Strict payment requires a CRL approval file");
  requirePaymentTlsRuntime("Strict", strictTls);
  await verifyRuntimeDigest(hop.runtimeSha384);
  const verifier = { ...hop.certificateVerifier };
  await verifyCertificateVerifier(verifier);
  const ca = readFileSync(hop.caFile, "utf8");
  const cert = readFileSync(hop.certFile, "utf8");
  // This deployment profile uses one direct issuer per hop. A chain with an
  // intermediate needs its own status distribution and path validation policy.
  const anchor = new X509Certificate(ca);
  const leaf = new X509Certificate(cert);
  for (const [pem, x509] of [
    [ca, anchor],
    [cert, leaf],
  ] as const) {
    const keyType = x509.publicKey.asymmetricKeyType;
    if (keyType === undefined)
      throw paymentRefusal(
        `Strict payment TLS requires native recognition of ML-DSA-87 certificates. Node ${process.version} with OpenSSL ${process.versions.openssl} could not identify the configured certificate key type.`,
      );
    if (
      pem.match(/-----BEGIN CERTIFICATE-----/g)?.length !== 1 ||
      keyType !== "ml-dsa-87"
    )
      throw paymentRefusal(
        "Strict payment requires one ML-DSA-87 certificate and a direct ML-DSA-87 trust anchor",
      );
  }
  requireTlsCertificatePurpose(leaf, purpose);
  const context: SecureContextOptions = {
    ca,
    cert,
    key: readFileSync(hop.keyFile),
    ...strictTls,
  };
  return { anchor, context, verifier };
}

async function verifyPeer(
  socket: TLSSocket,
  hop: StrictPaymentHop,
  anchor: X509Certificate,
  verifier: StrictPaymentHop["certificateVerifier"],
  purpose: TlsCertificatePurpose,
) {
  const peer = socket.getPeerX509Certificate();
  const local = socket.getX509Certificate();
  const negotiatedCipher = socket.getCipher()?.standardName;
  if (
    !socket.authorized ||
    socket.isSessionReused() ||
    socket.getProtocol() !== "TLSv1.3" ||
    negotiatedCipher !== cipher ||
    !peer ||
    !local ||
    peer.ca ||
    peer.publicKey.asymmetricKeyType !== "ml-dsa-87" ||
    !anchor.ca ||
    anchor.publicKey.asymmetricKeyType !== "ml-dsa-87" ||
    !peer.checkIssued(anchor) ||
    !peer.verify(anchor.publicKey) ||
    !peer.checkHost(hop.peerName, { subject: "never", wildcards: false })
  ) {
    throw paymentRefusal("Strict payment channel or peer identity refused");
  }
  requireTlsCertificatePurpose(peer, purpose);
  // Refuse an in-place issuer change until the listener is fenced and restarted.
  // Read status on every payment so an atomic CRL replacement takes effect.
  const provisioned = new X509Certificate(await readFile(hop.caFile));
  if (!provisioned.raw.equals(anchor.raw))
    throw paymentRefusal(
      "Strict payment trust anchor changed during listener lifetime",
    );
  const crl = await readFile(hop.crlFile);
  const crlSha384 = sha384(crl);
  const anchorSha384 = sha384(anchor.raw);
  await verifyApprovedCrl(hop.crlSha384File, crlSha384, anchorSha384);
  const verifierPath = await verifyCertificateVerifier(verifier);
  const directory = await mkdtemp(join(tmpdir(), "payment-trust-"));
  try {
    // Verify the exact anchor and CRL reported in the audit event. The operator
    // may replace the public source files while OpenSSL runs.
    const caFile = join(directory, "anchor.pem");
    const crlFile = join(directory, "status.crl");
    await writeFile(caFile, anchor.toString(), { mode: 0o600 });
    await writeFile(crlFile, crl, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        verifierPath,
        [
          "verify",
          "-trusted",
          caFile,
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
          crlFile,
          "-crl_check",
        ],
        { timeout: 4000, maxBuffer: 8192 },
        (error) => {
          if (error)
            reject(
              paymentRefusal("Strict certificate path or status refused", {
                cause: error,
              }),
            );
          else resolve();
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(peer.toString());
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  // Approval can advance while the external verifier is running.
  await verifyApprovedCrl(hop.crlSha384File, crlSha384, anchorSha384);
  // A successful TLS 1.3 handshake with exactly one locally enabled group
  // establishes the group on runtimes without a negotiated-group accessor.
  console.info(
    JSON.stringify({
      event: "payment-tls",
      peer: hop.peerName,
      localAddress: socket.localAddress,
      localPort: socket.localPort,
      remoteAddress: socket.remoteAddress,
      remotePort: socket.remotePort,
      crlFile: hop.crlFile,
      purpose,
      runtime: process.version,
      runtimeSha384: hop.runtimeSha384,
      openssl: process.versions.openssl,
      certificateVerifierSha384: verifier.sha384,
      profile: hop.profile,
      protocol: socket.getProtocol(),
      group,
      cipher: negotiatedCipher,
      localSha384: sha384(local.raw),
      peerSha384: sha384(peer.raw),
      anchorSha384,
      crlSha384,
      status: "current-signed-crl",
    }),
  );
}

function encodeFrame(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length === 0 || body.length > MAX_PAYMENT_BYTES)
    throw paymentRefusal("Payment exceeds frame limit");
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
        throw paymentRefusal("Invalid payment frame length");
      body = Buffer.alloc(length);
    }
    if (bodyBytes + bytes.length - offset > body.length)
      throw paymentRefusal("Unexpected trailing payment data");
    bodyBytes += bytes.copy(body, bodyBytes, offset);
    if (bodyBytes === body.length) {
      try {
        return JSON.parse(body.toString("utf8")) as unknown;
      } catch {
        throw paymentRefusal("Invalid payment frame JSON");
      }
    }
  }
  throw paymentRefusal("Payment channel closed before complete frame");
}

function deadline(socket: TLSSocket) {
  const timer = setTimeout(
    () => socket.destroy(paymentRefusal("Payment channel deadline exceeded")),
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
  const { anchor, context, verifier } = await credentials(hop, "sslclient");
  const socket = connect({
    ...context,
    host: hop.host,
    port: hop.port,
    servername: hop.peerName,
    rejectUnauthorized: true,
  });
  deadline(socket);
  try {
    await once(socket, "secureConnect");
    await verifyPeer(socket, hop, anchor, verifier, "sslserver");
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
  const { anchor, context, verifier } = await credentials(hop, "sslserver");
  const server = createServer(
    {
      ...context,
      requestCert: true,
      rejectUnauthorized: true,
      handshakeTimeout: deadlineMs,
    },
    (socket) => {
      deadline(socket);
      void (async () => {
        try {
          await verifyPeer(socket, hop, anchor, verifier, "sslclient");
          const payload = await readFrame(socket);
          socket.end(encodeFrame(await receive(payload)));
        } catch (error) {
          const reason =
            error instanceof Error ? refusalDiagnostics.get(error) : undefined;
          console.warn(
            "Payment refused:",
            reason ?? "invalid payment or receipt",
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
