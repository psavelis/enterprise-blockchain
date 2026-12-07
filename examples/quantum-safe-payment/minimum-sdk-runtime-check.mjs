import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KyberKem, MlDsaSigner } from "@psavelis/enterprise-blockchain/mpc";
import {
  createPaymentTransportServer,
  sendStrictPayment,
  startStrictPaymentReceiver,
} from "@psavelis/enterprise-blockchain/payment-transport";

assert.equal(process.version, "v22.14.0");
const sdk = JSON.parse(
  readFileSync(
    "node_modules/@psavelis/enterprise-blockchain/package.json",
    "utf8",
  ),
);
const optionalPeers = new Set([
  "./integrations",
  "./integrations/fabric",
  "./integrations/besu",
  "./integrations/corda",
  "./shared/telemetry",
  "./shared/telemetry-sdk",
]);
let loaded = 0;
for (const subpath of Object.keys(sdk.exports)) {
  if (optionalPeers.has(subpath)) continue;
  await import(sdk.name + subpath.slice(1));
  loaded++;
}
assert.equal(loaded, Object.keys(sdk.exports).length - optionalPeers.size);

const kem = new KyberKem();
const signer = new MlDsaSigner();
const message = Buffer.from("Synthetic SDK engine-floor check");
for (const [kemAlgorithm, signatureAlgorithm] of [
  ["ml-kem-768", "ml-dsa-65"],
  ["ml-kem-1024", "ml-dsa-87"],
]) {
  const wrapping = kem.generateKeyPair(kemAlgorithm);
  const { ciphertext, sharedSecret } = kem.encapsulate(
    wrapping.publicKey,
    kemAlgorithm,
  );
  assert.deepEqual(
    Buffer.from(kem.decapsulate(ciphertext, wrapping.secretKey, kemAlgorithm)),
    Buffer.from(sharedSecret),
  );
  const signing = signer.generateKeyPair(signatureAlgorithm);
  const { signature } = signer.sign(
    message,
    signing.secretKey,
    signatureAlgorithm,
  );
  assert.ok(
    signer.verify(message, signature, signing.publicKey, signatureAlgorithm),
  );
}

assert.throws(
  () =>
    createPaymentTransportServer(
      {
        cert: Buffer.alloc(0),
        ca: Buffer.alloc(0),
        key: Buffer.alloc(0),
        peerDnsName: "fixture.test",
      },
      () => assert.fail("Unsupported commercial TLS accepted a socket"),
    ),
  /Commercial payment TLS is unavailable with Node v22\.14\.0.*X25519MLKEM768/,
);
const missing = "/fixture/credentials-must-not-be-read";
const hop = {
  profile: "cnsa-2.0",
  host: "127.0.0.1",
  port: 0,
  peerName: "fixture.test",
  caFile: missing,
  certFile: missing,
  keyFile: missing,
  crlFile: missing,
  crlSha384File: missing,
};
const unsupported =
  /Strict payment TLS is unavailable with Node v22\.14\.0.*MLKEM1024/;
await assert.rejects(sendStrictPayment(hop, { amount: 1 }), unsupported);
await assert.rejects(
  startStrictPaymentReceiver(hop, () =>
    assert.fail("Unsupported strict TLS accepted a socket"),
  ),
  unsupported,
);
console.log(
  JSON.stringify({
    sdk: sdk.version,
    node: process.version,
    openssl: process.versions.openssl,
    exportsLoaded: loaded,
    commercialAndStrictEnvelopePrimitives: "passed",
    unsupportedCommercialAndStrictTls: "refused",
  }),
);
