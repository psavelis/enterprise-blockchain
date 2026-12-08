import { requireCommercialPaymentProcess } from "../../shared/src/payment-process-profile.js";
import { createHash, randomBytes } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

export interface AttestationChallenge {
  nonce: string;
  slot: string;
  keyHash: string;
  spendHash: string;
  issuedAt: number;
  expiresAt: number;
}

/** Bytes a test device signs with its provisioned ML-DSA-65 attestation key. */
export function attestationBytes(c: AttestationChallenge): Uint8Array {
  return Buffer.from(
    JSON.stringify([
      "P2MR_ATTEST_V1",
      c.nonce,
      c.slot,
      c.keyHash,
      c.spendHash,
      c.issuedAt,
      c.expiresAt,
    ]),
    "utf8",
  );
}

export class AttestationVerifier {
  readonly #root: Uint8Array;
  readonly #pending = new Map<string, AttestationChallenge>();

  constructor(trustedDeviceKey: Uint8Array) {
    requireCommercialPaymentProcess("Commercial P2MR device attestation");
    this.#root = Uint8Array.from(trustedDeviceKey);
  }

  issue(
    slot: string,
    keyHash: string,
    spend: Uint8Array,
  ): AttestationChallenge {
    requireCommercialPaymentProcess("Commercial P2MR device attestation");
    const issuedAt = Math.floor(Date.now() / 1000) * 1000;
    for (const [id, c] of this.#pending) {
      if (c.expiresAt < issuedAt) this.#pending.delete(id);
    }
    const challenge = {
      nonce: randomBytes(32).toString("hex"),
      slot,
      keyHash,
      spendHash: createHash("sha256").update(spend).digest("hex"),
      issuedAt,
      expiresAt: issuedAt + 60_000,
    };
    this.#pending.set(challenge.nonce, challenge);
    return { ...challenge };
  }

  consume(
    proof: string,
    slot: string,
    keyHash: string,
    spend: Uint8Array,
    now: number,
  ): boolean {
    requireCommercialPaymentProcess("Commercial P2MR device attestation");
    try {
      const { nonce, signature } = JSON.parse(proof) as {
        nonce: string;
        signature: string;
      };
      const challenge = this.#pending.get(nonce);
      if (
        !challenge ||
        !Number.isSafeInteger(now) ||
        now < challenge.issuedAt ||
        now > challenge.expiresAt ||
        challenge.slot !== slot ||
        challenge.keyHash !== keyHash ||
        challenge.spendHash !==
          createHash("sha256").update(spend).digest("hex") ||
        typeof signature !== "string" ||
        !/^[0-9a-f]+$/.test(signature) ||
        !ml_dsa65.verify(
          Buffer.from(signature, "hex"),
          attestationBytes(challenge),
          this.#root,
        )
      )
        return false;
      this.#pending.delete(nonce);
      return true;
    } catch {
      return false;
    }
  }
}
