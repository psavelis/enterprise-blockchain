import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { once } from "node:events";
import {
  approveTestCrl,
  createTestPaymentHops,
} from "../hybrid-kem-settlement/test-payment-hops.mjs";
const {
  createPaymentTransportServer,
  sendStrictPayment,
  startStrictPaymentReceiver,
  startStrictPaymentIngress,
  MAX_PAYMENT_BYTES,
} =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? await import("@psavelis/enterprise-blockchain/payment-transport")
    : await import("../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js");

// The staged payment runtime supports the hybrid commercial group. Exercise
// dispatch on a listener whose TLS context was created before strict policy.
const policy = process.env.PAYMENT_PROFILE;
try {
  process.env.PAYMENT_PROFILE = "commercial";
  let admitted = 0;
  const existing = createPaymentTransportServer(
    { peerDnsName: "fixture.test" },
    () => admitted++,
  );
  for (const configured of ["cnsa-2.0", "unknown"]) {
    process.env.PAYMENT_PROFILE = configured;
    let closed = 0;
    existing.emit("secureConnection", { destroy: () => closed++ });
    assert.equal(closed, 1);
    assert.equal(admitted, 0);
  }
  console.log(
    "Commercial TLS listener created before strict policy refused dispatch",
  );
} finally {
  if (policy === undefined) delete process.env.PAYMENT_PROFILE;
  else process.env.PAYMENT_PROFILE = policy;
}

const directory = mkdtempSync(join(tmpdir(), "payment-hop-test-"));
const services = [];
let posted = 0;
let accept = true;
const operatorDetail = "Synthetic receiver decline";
try {
  const { sender, ingressInbound, ingressOutbound, receiver, issue, openssl } =
    createTestPaymentHops(directory);
  const certificateFiles = (name) => ({
    certFile: join(directory, name + ".pem"),
    keyFile: join(directory, name + ".key"),
  });
  issue("edge", "no-server-purpose", "ingress.test", undefined);
  const noServerPurpose = certificateFiles("no-server-purpose");
  await assert.rejects(
    startStrictPaymentReceiver(
      { ...ingressInbound, ...noServerPurpose },
      async () => assert.fail("A leaf without serverAuth must not start"),
    ),
    /explicit sslserver extended key usage/,
  );
  issue(
    "edge",
    "wildcard-client-purpose",
    "sender.test",
    "clientAuth,anyExtendedKeyUsage",
  );
  await assert.rejects(
    sendStrictPayment(
      { ...sender, ...certificateFiles("wildcard-client-purpose") },
      {},
    ),
    /explicit sslclient extended key usage/,
  );
  const peerWithoutPurpose = createServer({
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ecdhCurve: "MLKEM1024",
    ciphers: "TLS_AES_256_GCM_SHA384",
    sigalgs: "mldsa87",
    ca: readFileSync(ingressInbound.caFile),
    cert: readFileSync(noServerPurpose.certFile),
    key: readFileSync(noServerPurpose.keyFile),
    requestCert: true,
    rejectUnauthorized: true,
  });
  peerWithoutPurpose.listen(0, sender.host);
  services.push(peerWithoutPurpose);
  await once(peerWithoutPurpose, "listening");
  await assert.rejects(
    sendStrictPayment(
      { ...sender, port: peerWithoutPurpose.address().port },
      {},
    ),
    /explicit sslserver extended key usage/,
  );
  console.log("Strict TLS refused missing and wildcard certificate purposes");
  const receiverVerifierPath = join(directory, "receiver-verifier");
  symlinkSync(receiver.certificateVerifier.executable, receiverVerifierPath);
  const backend = await startStrictPaymentReceiver(
    {
      ...receiver,
      certificateVerifier: {
        ...receiver.certificateVerifier,
        executable: receiverVerifierPath,
      },
    },
    async (payload) => {
      assert.equal(payload.beneficiary, "NOVA-EUR-CLEARING-001");
      if (!accept) throw new Error(operatorDetail);
      posted++;
      return { accepted: true };
    },
  );
  services.push(backend);
  ingressOutbound.port = backend.address().port;
  await assert.rejects(
    startStrictPaymentReceiver(
      { ...receiver, runtimeSha384: "0".repeat(96) },
      async () =>
        assert.fail("An unapproved Node runtime must not receive a payment"),
    ),
    /runtime differs from the approved Node executable/,
  );
  await assert.rejects(
    sendStrictPayment({ ...sender, runtimeSha384: undefined }, {}),
    /requires an approved Node executable SHA-384/,
  );
  await assert.rejects(
    startStrictPaymentReceiver(
      {
        ...receiver,
        certificateVerifier: {
          ...receiver.certificateVerifier,
          sha384: "0".repeat(96),
        },
      },
      async () =>
        assert.fail("An unapproved certificate verifier must not start"),
    ),
    /certificate verifier differs from the approved executable/,
  );
  await assert.rejects(
    sendStrictPayment({ ...sender, certificateVerifier: undefined }, {}),
    /requires an approved certificate verifier path and SHA-384/,
  );
  assert.equal(posted, 0);
  const proxy = await startStrictPaymentIngress(
    ingressInbound,
    ingressOutbound,
  );
  services.push(proxy);
  sender.port = proxy.address().port;
  const payload = {
    beneficiary: "NOVA-EUR-CLEARING-001",
    message: "e".repeat(12 * 1024),
  };
  assert.deepEqual(await sendStrictPayment(sender, payload), {
    accepted: true,
  });
  const started = performance.now();
  const count = 24,
    concurrency = 4;
  for (let i = 0; i < count; i += concurrency)
    await Promise.all(
      Array.from({ length: concurrency }, () =>
        sendStrictPayment(sender, payload),
      ),
    );
  const runtimeMs = performance.now() - started;
  assert.equal(posted, 1 + count);
  console.log(
    JSON.stringify({
      load: "two independent loopback TLS handshakes per synthetic payment",
      count,
      concurrency,
      messageBytes: Buffer.byteLength(JSON.stringify(payload)),
      runtimeMs,
      requestsPerSecond: (count * 1000) / runtimeMs,
    }),
  );
  const empty = { ...payload, message: "" };
  const limit = {
    ...empty,
    message: "a".repeat(
      MAX_PAYMENT_BYTES - Buffer.byteLength(JSON.stringify(empty)),
    ),
  };
  await sendStrictPayment(sender, limit);
  const expected = posted;
  async function refused(label, op) {
    await assert.rejects(op);
    assert.equal(posted, expected);
    console.log("Payment refused before backend posting:", label);
  }
  const warn = console.warn;
  const warnings = [];
  try {
    accept = false;
    console.warn = (...args) => warnings.push(args.join(" "));
    await assert.rejects(sendStrictPayment(sender, payload));
  } finally {
    console.warn = warn;
    accept = true;
  }
  assert.equal(posted, expected);
  assert.ok(warnings.includes("Payment refused: invalid payment or receipt"));
  assert.ok(warnings.every((message) => !message.includes(operatorDetail)));
  console.log("Strict payment transport redacts receiver application errors");
  await refused("limit + 1 byte", () =>
    sendStrictPayment(sender, { ...limit, message: limit.message + "a" }),
  );
  console.log("Maximum accepted UTF-8 JSON bytes:", MAX_PAYMENT_BYTES);
  await refused("unknown payment profile", () =>
    sendStrictPayment({ ...sender, profile: "legacy" }, payload),
  );
  const backendName = ingressOutbound.peerName;
  ingressOutbound.peerName = "other-receiver.test";
  await refused("wrong backend identity", () =>
    sendStrictPayment(sender, payload),
  );
  ingressOutbound.peerName = backendName;
  const status = readFileSync(receiver.crlFile);
  openssl(
    "ca",
    "-batch",
    "-config",
    "internal.cnf",
    "-gencrl",
    "-crl_lastupdate",
    "20000101000000Z",
    "-crl_nextupdate",
    "20010101000000Z",
    "-out",
    "internal.crl",
  );
  approveTestCrl(receiver);
  await refused("expired signed backend CRL", () =>
    sendStrictPayment(sender, payload),
  );
  writeFileSync(receiver.crlFile, status);
  approveTestCrl(receiver);
  await refused("missing sender-side CRL", () =>
    sendStrictPayment(
      { ...sender, crlFile: join(directory, "absent") },
      payload,
    ),
  );
  await refused("missing sender-side CRL approval file", () =>
    sendStrictPayment(
      { ...sender, crlSha384File: join(directory, "absent-approval") },
      payload,
    ),
  );
  await refused("omitted CRL approval configuration", () =>
    sendStrictPayment({ ...sender, crlSha384File: undefined }, payload),
  );
  const limited = join(directory, "base-provider.cnf");
  writeFileSync(
    limited,
    [
      "openssl_conf = init",
      "[init]",
      "providers = providers",
      "[providers]",
      "base = base_only",
      "[base_only]",
      "activate = 1",
    ].join("\n"),
  );
  const oldConfig = process.env.OPENSSL_CONF;
  process.env.OPENSSL_CONF = limited;
  try {
    await refused("certificate validation provider without ML-DSA-87", () =>
      sendStrictPayment(sender, payload),
    );
  } finally {
    if (oldConfig === undefined) delete process.env.OPENSSL_CONF;
    else process.env.OPENSSL_CONF = oldConfig;
  }
  await refused("unavailable verification provider", () =>
    sendStrictPayment(
      {
        ...sender,
        certificateVerifier: {
          ...sender.certificateVerifier,
          executable: join(directory, "missing-verifier"),
        },
      },
      payload,
    ),
  );
  unlinkSync(receiverVerifierPath);
  writeFileSync(receiverVerifierPath, "changed verifier bytes");
  try {
    await refused("certificate verifier changed after listener startup", () =>
      sendStrictPayment(sender, payload),
    );
  } finally {
    unlinkSync(receiverVerifierPath);
    symlinkSync(receiver.certificateVerifier.executable, receiverVerifierPath);
  }
  for (const options of [
    { ecdhCurve: "MLKEM768", ciphers: "TLS_AES_256_GCM_SHA384" },
    { ecdhCurve: "MLKEM1024", ciphers: "TLS_AES_128_GCM_SHA256" },
  ]) {
    const weaker = createServer(
      {
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ...options,
        ca: readFileSync(receiver.caFile),
        cert: readFileSync(receiver.certFile),
        key: readFileSync(receiver.keyFile),
        requestCert: true,
        rejectUnauthorized: true,
      },
      (s) => s.destroy(),
    );
    weaker.listen(0, "127.0.0.1");
    await once(weaker, "listening");
    services.push(weaker);
    ingressOutbound.port = weaker.address().port;
    await refused(
      "backend offered " + options.ecdhCurve + " / " + options.ciphers,
      () => sendStrictPayment(sender, payload),
    );
  }
  ingressOutbound.port = backend.address().port;
  openssl("ca", "-batch", "-config", "internal.cnf", "-revoke", "proxy.pem");
  openssl(
    "ca",
    "-batch",
    "-config",
    "internal.cnf",
    "-gencrl",
    "-out",
    "internal.crl",
  );
  approveTestCrl(receiver);
  await refused("revoked proxy client on established backend listener", () =>
    sendStrictPayment(sender, payload),
  );
} finally {
  await Promise.all(
    services.map((s) => new Promise((resolve) => s.close(resolve))),
  );
  rmSync(directory, { recursive: true, force: true });
}
