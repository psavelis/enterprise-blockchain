import { X509Certificate } from "node:crypto";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPaymentTransportServer,
  PAYMENT_TLS_GROUP as group,
} from "../../modules/integrations/shared/src/payment-transport.ts";

// Local commercial payment profile. OpenSSL performs the RFC 10024 key exchange.
const receiver = "receiving-bank.test";
const sender = "sending-bank.test";
const directory = mkdtempSync(join(tmpdir(), "payment-transport-"));
const request = "PAYMENT-TRANSPORT-DEMO-001\n";

function certificateCommand(...args) {
  execFileSync("openssl", args, {
    cwd: directory,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function issue(name, dns, purpose) {
  certificateCommand(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-noenc",
    "-subj",
    "/CN=" + dns,
    "-keyout",
    name + ".key",
    "-out",
    name + ".csr",
  );
  writeFileSync(
    join(directory, name + ".ext"),
    `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${purpose}\nsubjectAltName=DNS:${dns}\n`,
  );
  certificateCommand(
    "x509",
    "-req",
    "-in",
    name + ".csr",
    "-CA",
    "root.pem",
    "-CAkey",
    "root.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    name + ".ext",
    "-out",
    name + ".pem",
  );
}

function connect(port, credential, groups) {
  return new Promise((resolve) => {
    const client = execFile(
      "openssl",
      [
        "s_client",
        "-connect",
        "127.0.0.1:" + port,
        "-servername",
        receiver,
        "-verify_hostname",
        receiver,
        "-verify_return_error",
        "-CAfile",
        "root.pem",
        "-cert",
        credential + ".pem",
        "-key",
        credential + ".key",
        "-tls1_3",
        "-groups",
        groups,
        "-brief",
        "-ign_eof",
      ],
      { cwd: directory, timeout: 5000 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
    client.stdin.on("error", () => {});
    client.stdin.end(request);
  });
}

let server;
const connections = new Set();
try {
  certificateCommand(
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-noenc",
    "-days",
    "1",
    "-subj",
    "/CN=Local transport test CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign",
    "-keyout",
    "root.key",
    "-out",
    "root.pem",
  );
  issue("receiver", receiver, "serverAuth");
  issue("sender", sender, "clientAuth");
  issue("rotated", sender, "clientAuth");
  issue("other", "other-bank.test", "clientAuth");
  for (const name of ["root", "receiver", "sender", "rotated"]) {
    const certificate = new X509Certificate(
      readFileSync(join(directory, name + ".pem")),
    );
    assert.equal(certificate.publicKey.asymmetricKeyType, "ec");
    assert.equal(
      certificate.publicKey.asymmetricKeyDetails?.namedCurve,
      "prime256v1",
    );
    console.log(name, certificate.subject, "P-256", certificate.fingerprint256);
  }
  let receipts = 0;
  server = createPaymentTransportServer(
    {
      cert: readFileSync(join(directory, "receiver.pem")),
      key: readFileSync(join(directory, "receiver.key")),
      ca: readFileSync(join(directory, "root.pem")),
      peerDnsName: sender,
    },
    (peer, cert) => {
      peer.on("error", () => {});
      peer.setTimeout(3000, () => peer.destroy());
      let data = "";
      peer.setEncoding("utf8");
      peer.on("data", (chunk) => {
        data += chunk;
        if (!request.startsWith(data)) {
          peer.destroy();
          return;
        }
        if (data === request) {
          receipts++;
          peer.end(
            JSON.stringify({
              peer: sender,
              serial: cert.serialNumber,
              protocol: peer.getProtocol(),
              reference: data.trim(),
            }) + "\n",
          );
        }
      });
    },
  );
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const serials = new Set();
  for (const credential of ["sender", "rotated"]) {
    const { error, stdout, stderr } = await connect(port, credential, group);
    assert.ifError(error);
    assert.match(stderr, /Verification: OK/i);
    assert.match(
      stderr,
      /(?:Negotiated TLS1.3 group|Server Temp Key):[^\n]*X25519MLKEM768/i,
    );
    const decision = JSON.parse(stdout.trim());
    assert.equal(decision.peer, sender);
    assert.equal(decision.protocol, "TLSv1.3");
    assert.equal(decision.reference, request.trim());
    serials.add(decision.serial);
    console.log(
      `${credential}: ${decision.protocol} ${group}, client verified ${receiver}, server admitted ${decision.peer} (serial ${decision.serial})`,
    );
  }
  assert.equal(serials.size, 2);
  const other = await connect(port, "other", group);
  assert.equal(other.stdout.trim(), "DENIED peer identity");
  const fallback = await connect(port, "sender", "X25519");
  assert.ok(fallback.error);
  assert.match(fallback.stderr, /handshake failure|no suitable key share/i);
  assert.equal(receipts, 2);
  console.log(
    "Other bank denied. X25519-only handshake refused. Accepted application requests: 2.",
  );
} finally {
  for (const socket of connections) socket.destroy();
  server?.close();
  rmSync(directory, { recursive: true, force: true });
}
