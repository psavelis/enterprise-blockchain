import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { once } from "node:events";
import { createTestPaymentHops } from "../hybrid-kem-settlement/test-payment-hops.mjs";
import {
  sendStagingPayment,
  startPaymentReceiver,
  startPaymentIngress,
  MAX_PAYMENT_BYTES,
} from "./staging-transport.ts";

const directory = mkdtempSync(join(tmpdir(), "payment-hop-test-"));
const services = [];
let posted = 0;
try {
  const { sender, ingressInbound, ingressOutbound, receiver, openssl } =
    createTestPaymentHops(directory);
  const backend = await startPaymentReceiver(receiver, async (payload) => {
    assert.equal(payload.beneficiary, "NOVA-EUR-CLEARING-001");
    posted++;
    return { accepted: true };
  });
  services.push(backend);
  ingressOutbound.port = backend.address().port;
  const proxy = await startPaymentIngress(ingressInbound, ingressOutbound);
  services.push(proxy);
  sender.port = proxy.address().port;
  const payload = {
    beneficiary: "NOVA-EUR-CLEARING-001",
    message: "e".repeat(12 * 1024),
  };
  assert.deepEqual(await sendStagingPayment(sender, payload), {
    accepted: true,
  });
  const started = performance.now();
  const count = 24,
    concurrency = 4;
  for (let i = 0; i < count; i += concurrency)
    await Promise.all(
      Array.from({ length: concurrency }, () =>
        sendStagingPayment(sender, payload),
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
  await sendStagingPayment(sender, limit);
  const expected = posted;
  async function refused(label, op) {
    await assert.rejects(op);
    assert.equal(posted, expected);
    console.log("Payment refused before backend posting:", label);
  }
  await refused("limit + 1 byte", () =>
    sendStagingPayment(sender, { ...limit, message: limit.message + "a" }),
  );
  console.log("Maximum accepted UTF-8 JSON bytes:", MAX_PAYMENT_BYTES);
  await refused("unknown payment profile", () =>
    sendStagingPayment({ ...sender, profile: "legacy" }, payload),
  );
  const backendName = ingressOutbound.peerName;
  ingressOutbound.peerName = "other-receiver.test";
  await refused("wrong backend identity", () =>
    sendStagingPayment(sender, payload),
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
  await refused("expired signed backend CRL", () =>
    sendStagingPayment(sender, payload),
  );
  writeFileSync(receiver.crlFile, status);
  await refused("missing sender-side CRL", () =>
    sendStagingPayment(
      { ...sender, crlFile: join(directory, "absent") },
      payload,
    ),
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
      sendStagingPayment(sender, payload),
    );
  } finally {
    if (oldConfig === undefined) delete process.env.OPENSSL_CONF;
    else process.env.OPENSSL_CONF = oldConfig;
  }
  const validator = process.env.PAYMENT_OPENSSL;
  process.env.PAYMENT_OPENSSL = join(directory, "unsupported-provider");
  try {
    await refused("unavailable verification provider", () =>
      sendStagingPayment(sender, payload),
    );
  } finally {
    if (validator === undefined) delete process.env.PAYMENT_OPENSSL;
    else process.env.PAYMENT_OPENSSL = validator;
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
      () => sendStagingPayment(sender, payload),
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
  await refused("revoked proxy client on established backend listener", () =>
    sendStagingPayment(sender, payload),
  );
} finally {
  await Promise.all(
    services.map((s) => new Promise((resolve) => s.close(resolve))),
  );
  rmSync(directory, { recursive: true, force: true });
}
