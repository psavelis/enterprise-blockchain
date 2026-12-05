import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { testCertificateAuthority } from "./test-certificate-authority.mjs";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tool = process.env.PAYMENT_OPENSSL ?? "openssl";
const group = "MLKEM1024";
const suite = "TLS_AES_256_GCM_SHA384";
const signature = "mldsa87";
const receiver = "receiving-bank.test";
const sender = "sending-bank.test";
const explicitTrust = ["-no-CAfile", "-no-CApath", "-no-CAstore"];
const strict = [
  "-tls1_3",
  "-ciphersuites",
  suite,
  "-sigalgs",
  signature,
  ...explicitTrust,
];

const probe = (...args) =>
  execFileSync(tool, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
let version;
try {
  version = probe("version").trim();
  assert.ok(
    probe("list", "-tls-groups", "-tls1_3")
      .split(/[:\s]+/)
      .includes(group),
  );
  assert.ok(
    probe("list", "-tls-signature-algorithms")
      .split(/[:\s]+/)
      .includes(signature),
  );
} catch {
  throw new Error(
    "Strict payment TLS requires OpenSSL with MLKEM1024 and mldsa87 TLS support",
  );
}

const directory = mkdtempSync(join(tmpdir(), "strict-payment-tls-"));
const { openssl, write, createCa, issue } = testCertificateAuthority(
  directory,
  tool,
  () => statusPort,
);

let statusPort;
let statusRequests = 0;
const status = createHttpServer((request, response) => {
  if (
    request.method !== "GET" ||
    !["/root.crl", "/replacement.crl"].includes(request.url)
  ) {
    response.writeHead(404).end();
    return;
  }
  statusRequests++;
  response
    .writeHead(200, { "content-type": "application/pkix-crl" })
    .end(readFileSync(join(directory, request.url.slice(1) + ".der")));
});

function crl(ca) {
  openssl(
    "ca",
    "-batch",
    "-config",
    ca + ".cnf",
    "-gencrl",
    "-out",
    ca + ".crl",
  );
  assert.match(
    openssl("crl", "-in", ca + ".crl", "-noout", "-text"),
    /Signature Algorithm:\s*ML-DSA-87/i,
  );
  openssl(
    "crl",
    "-in",
    ca + ".crl",
    "-outform",
    "DER",
    "-out",
    ca + ".crl.der",
  );
}

function checkChain(name, identity) {
  const cert = openssl("x509", "-in", name + ".pem", "-noout", "-text");
  assert.match(cert, /Public Key Algorithm:\s*ML-DSA-87/i);
  assert.match(cert, /Signature Algorithm:\s*ML-DSA-87/i);
  if (identity)
    assert.match(cert, new RegExp("DNS:" + identity.replaceAll(".", "\\.")));
  return openssl(
    "x509",
    "-in",
    name + ".pem",
    "-noout",
    "-serial",
    "-fingerprint",
    "-sha384",
  )
    .trim()
    .replaceAll("\n", " ");
}

async function availablePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function connect({
  authority = "root",
  server = "receiver",
  client = "sender",
  offered = group,
} = {}) {
  for (const endpoint of ["server", "client"]) {
    const response = await fetch(
      "http://127.0.0.1:" + statusPort + "/" + authority + ".crl",
      {
        signal: AbortSignal.timeout(2500),
      },
    );
    if (!response.ok) throw new Error("Certificate status unavailable");
    write(
      endpoint + "-downloaded.crl",
      Buffer.from(await response.arrayBuffer()),
    );
  }
  const port = await availablePort();
  const service = spawn(
    tool,
    [
      "s_server",
      "-accept",
      "127.0.0.1:" + port,
      "-cert",
      server + ".pem",
      "-key",
      server + ".key",
      "-Verify",
      "1",
      "-verify_return_error",
      "-verify_hostname",
      sender,
      "-verifyCAfile",
      authority + ".pem",
      "-CRL",
      "server-downloaded.crl",
      "-CRLform",
      "DER",
      "-x509_strict",
      "-crl_check",
      "-www",
      "-no_ticket",
      "-num_tickets",
      "0",
      "-groups",
      group,
      ...strict,
    ],
    { cwd: directory, stdio: ["ignore", "pipe", "pipe"] },
  );
  const closed = new Promise((resolve) => service.once("close", resolve));
  let output = "";
  let serverErrors = "";
  service.stderr.on("data", (chunk) => {
    serverErrors += chunk;
  });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Strict TLS listener did not start")),
        5000,
      );
      service.on("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      service.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error("Strict TLS listener exited: " + serverErrors));
      });
      service.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("ACCEPT")) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    return await new Promise((resolve) => {
      const peer = execFile(
        tool,
        [
          "s_client",
          "-connect",
          "127.0.0.1:" + port,
          "-servername",
          receiver,
          "-verify_hostname",
          receiver,
          "-verify_return_error",
          "-verifyCAfile",
          authority + ".pem",
          "-CRL",
          "client-downloaded.crl",
          "-CRLform",
          "DER",
          "-x509_strict",
          "-crl_check",
          "-cert",
          client + ".pem",
          "-key",
          client + ".key",
          "-brief",
          "-ign_eof",
          "-groups",
          offered,
          ...strict,
        ],
        { cwd: directory, timeout: 5000 },
        (error, stdout, stderr) =>
          resolve({ error, stdout, stderr, serverErrors }),
      );
      peer.stdin.on("error", () => {});
      peer.stdin.end("GET /payment HTTP/1.0\r\n\r\n");
    });
  } finally {
    service.kill();
    await closed;
  }
}

function admitted(result) {
  assert.ifError(result.error);
  assert.match(result.stdout, /HTTP\/1\.0 200/i);
  assert.match(result.stderr, /Protocol version:\s*TLSv1\.3/i);
  assert.match(result.stderr, /Ciphersuite:\s*TLS_AES_256_GCM_SHA384/i);
  assert.match(
    result.stderr,
    /(?:Negotiated TLS1\.3 group|Server Temp Key):[^\n]*MLKEM1024/i,
  );
  assert.match(
    result.stderr,
    /(?:Signature type|Peer signature type):[^\n]*(?:ML-DSA-87|mldsa87)/i,
  );
  assert.match(result.stderr, /Verification:\s*OK/i);
}

function refused(result, reason) {
  assert.doesNotMatch(result.stdout, /HTTP\/1\.0 200/i);
  assert.match(result.stderr + "\n" + result.serverErrors, reason);
}

try {
  status.listen(0, "127.0.0.1");
  await once(status, "listening");
  statusPort = status.address().port;
  createCa("root");
  createCa("replacement");
  issue("root", "receiver", receiver, "serverAuth");
  issue("root", "sender", sender, "clientAuth");
  issue("root", "rotated", sender, "clientAuth");
  issue("root", "expired", sender, "clientAuth", { expired: true });
  issue("root", "classical", sender, "clientAuth", { classical: true });
  issue("root", "wrong-san", "other-bank.test", "clientAuth");
  issue("replacement", "recovered", sender, "clientAuth");
  issue("replacement", "replacement-receiver", receiver, "serverAuth");
  crl("root");
  crl("replacement");
  openssl(
    "verify",
    "-CAfile",
    "root.pem",
    "-x509_strict",
    "-check_ss_sig",
    "receiver.pem",
  );
  admitted(await connect());
  assert.ok(statusRequests >= 2, "Both peers must download certificate status");
  admitted(await connect({ client: "rotated" }));
  refused(
    await connect({ offered: "MLKEM768" }),
    /handshake failure|no suitable key share|no suitable groups/i,
  );
  refused(
    await connect({ client: "classical" }),
    /certificate required|no suitable signature/i,
  );
  refused(
    await connect({ client: "recovered" }),
    /unknown ca|unable to get local issuer/i,
  );
  refused(
    await connect({ client: "wrong-san" }),
    /hostname mismatch|bad certificate/i,
  );
  refused(await connect({ client: "expired" }), /expired/i);
  openssl("ca", "-batch", "-config", "root.cnf", "-revoke", "sender.pem");
  crl("root");
  refused(await connect(), /revoked/i);
  admitted(await connect({ client: "rotated" }));
  refused(
    await connect({ authority: "replacement", client: "recovered" }),
    /unknown ca|unable to get local issuer/i,
  );
  admitted(
    await connect({
      authority: "replacement",
      server: "replacement-receiver",
      client: "recovered",
    }),
  );
  console.log(version);
  console.log("TLSv1.3", group, suite, "ML-DSA-87 mutual authentication");
  for (const [name, identity] of [
    ["root"],
    ["receiver", receiver],
    ["sender", sender],
    ["rotated", sender],
    ["replacement"],
    ["replacement-receiver", receiver],
    ["recovered", sender],
  ])
    console.log(name, identity ?? "trust anchor", checkChain(name, identity));
  console.log(
    "Verified issuance, leaf rollover, CRL revocation, expiry and root recovery.",
  );
  console.log(
    "Refused weaker group, classical credential, wrong peer identity and untrusted issuer.",
  );
} finally {
  if (status.listening) await new Promise((resolve) => status.close(resolve));
  rmSync(directory, { recursive: true, force: true });
}
