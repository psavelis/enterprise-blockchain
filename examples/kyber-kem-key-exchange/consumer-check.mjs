import assert from "node:assert/strict";
import {
  createPublicKey,
  decapsulate,
  encapsulate,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { KyberKem, MlDsaSigner } from "@psavelis/enterprise-blockchain/mpc";

const lock = JSON.parse(
  readFileSync(new URL("package-lock.json", import.meta.url), "utf8"),
);
const versionOf = (pkg) => lock.packages["node_modules/" + pkg].version;
console.log(
  `SDK ${versionOf("@psavelis/enterprise-blockchain")}, Noble ${versionOf("@noble/post-quantum")}, Node ${process.version}, OpenSSL ${process.versions.openssl}`,
);
const message = Buffer.from(
  "synthetic payment instruction for SDK interoperability",
  "utf8",
);
for (const algorithm of [
  "ml-kem-512",
  "ml-kem-768",
  "ml-kem-1024",
  "ml-dsa-44",
  "ml-dsa-65",
  "ml-dsa-87",
]) {
  const kem = algorithm.startsWith("ml-kem");
  const wrapper = kem ? new KyberKem() : new MlDsaSigner();
  const sdk = wrapper.generateKeyPair(algorithm);
  const native = generateKeyPairSync(algorithm);
  // Node exports PQ public keys as SPKI. The BIT STRING ends with the raw FIPS public key.
  const spki = native.publicKey.export({ format: "der", type: "spki" });
  const prefixLength = spki.length - sdk.publicKey.length;
  assert.ok(prefixLength > 0);
  const nativeRaw = spki.subarray(prefixLength);
  const sdkPublic = createPublicKey({
    format: "der",
    type: "spki",
    key: Buffer.concat([spki.subarray(0, prefixLength), sdk.publicKey]),
  });
  assert.equal(sdkPublic.asymmetricKeyType, algorithm);
  if (kem) {
    const wrapped = wrapper.encapsulate(nativeRaw, algorithm);
    assert.deepEqual(
      Buffer.from(wrapped.sharedSecret),
      decapsulate(native.privateKey, wrapped.ciphertext),
    );
    console.log(`${algorithm} SDK encapsulate -> OpenSSL decapsulate: pass`);
    const { ciphertext, sharedKey } = encapsulate(sdkPublic);
    assert.deepEqual(
      Buffer.from(wrapper.decapsulate(ciphertext, sdk.secretKey, algorithm)),
      sharedKey,
    );
    console.log(`${algorithm} OpenSSL encapsulate -> SDK decapsulate: pass`);
  } else {
    const signed = wrapper.sign(message, sdk.secretKey, algorithm);
    assert.ok(verify(null, message, sdkPublic, signed.signature));
    console.log(`${algorithm} SDK sign -> OpenSSL verify: pass`);
    assert.ok(
      wrapper.verify(
        message,
        sign(null, message, native.privateKey),
        nativeRaw,
        algorithm,
      ),
    );
    console.log(`${algorithm} OpenSSL sign -> SDK verify: pass`);
  }
}
