import assert from "node:assert/strict";
import { it } from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
const sdkName = "@psavelis/enterprise-blockchain/p2mr";
const {
  AttestationVerifier,
  attestationBytes,
  hashPublicKey,
  createHsmAttestedLeaf,
  interpretScript,
} =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(sdkName)) as typeof import("../modules/p2mr/src/index.js"))
    : await import("../modules/p2mr/src/index.js");

it("accepts one fresh, spend-bound attestation from the provisioned device", () => {
  const device = ml_dsa65.keygen(),
    owner = ml_dsa65.keygen();
  const keyHash = hashPublicKey(owner.publicKey);
  const verifier = new AttestationVerifier(device.publicKey);
  const message = Buffer.from("test-only payment");
  const challenge = verifier.issue("slot-1", keyHash, message);
  const seal = (secret: Uint8Array) =>
    JSON.stringify({
      nonce: challenge.nonce,
      signature: Buffer.from(
        ml_dsa65.sign(attestationBytes(challenge), secret),
      ).toString("hex"),
    });
  const proof = seal(device.secretKey),
    now = challenge.issuedAt;
  assert.equal(
    verifier.consume(seal(owner.secretKey), "slot-1", keyHash, message, now),
    false,
  );
  assert.equal(verifier.consume(proof, "slot-2", keyHash, message, now), false);
  assert.equal(
    verifier.consume(proof, "slot-1", "00".repeat(32), message, now),
    false,
  );
  assert.equal(
    verifier.consume(
      proof,
      "slot-1",
      keyHash,
      Buffer.from("other payment"),
      now,
    ),
    false,
  );
  assert.equal(
    verifier.consume(
      proof,
      "slot-1",
      keyHash,
      message,
      challenge.expiresAt + 1,
    ),
    false,
  );
  const options = {
    leaf: createHsmAttestedLeaf(keyHash, "slot-1"),
    message,
    witness: {
      publicKeys: [owner.publicKey],
      signatures: [ml_dsa65.sign(message, owner.secretKey)],
      hsmAttestation: proof,
    },
    currentTime: now,
    attestationVerifier: verifier,
    settlement: true,
  };
  assert.equal(
    interpretScript({
      leaf: options.leaf,
      message,
      witness: options.witness,
      currentTime: now,
      settlement: true,
    }).valid,
    false,
  );
  assert.equal(interpretScript(options).valid, true);
  assert.equal(interpretScript(options).valid, false);
});
