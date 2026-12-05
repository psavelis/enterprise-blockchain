import { createPublicKey, randomUUID } from "node:crypto";
import { MlDsaSigner } from "./dsa.js";
import { HybridKem } from "./hybrid-kem.js";

export type BankKeyPurpose =
  | "instruction-signing"
  | "envelope-decryption"
  | "officer-approval"
  | "ledger-spending";
export interface BankKey {
  subject: string;
  purpose: BankKeyPurpose;
  handle: string;
  algorithm: "ML-DSA-65" | "X25519+ML-KEM-768";
  publicKey: string;
  x25519Spki: string;
}
export interface BankKeyRecord extends BankKey {
  revision: number;
  validFrom: number;
  validUntil: number;
  revoked: boolean;
}

const dsa = new MlDsaSigner();
const kem = new HybridKem();
export function encodeBankKeyRecord(r: BankKeyRecord): Buffer {
  return Buffer.from(
    JSON.stringify([
      "bank-key/v1",
      r.subject,
      r.purpose,
      r.handle,
      r.algorithm,
      r.publicKey,
      r.x25519Spki,
      r.revision,
      r.validFrom,
      r.validUntil,
      r.revoked,
    ]),
  );
}

/** The consortium registrar authenticates key enrollment out of band. */
export class BankKeyDirectory {
  readonly #root: Uint8Array;
  readonly #records = new Map<string, Readonly<BankKeyRecord>>();
  constructor(
    rootPublicKey: Uint8Array,
    private readonly now = Date.now,
  ) {
    this.#root = Uint8Array.from(rootPublicKey);
  }
  publish(record: BankKeyRecord, signature: Uint8Array): void {
    const id = JSON.stringify([record.subject, record.purpose]);
    const current = this.#records.get(id);
    if (
      !dsa.verify(
        encodeBankKeyRecord(record),
        signature,
        this.#root,
        "ml-dsa-65",
      )
    )
      throw new Error("Untrusted key record");
    if (
      !Number.isSafeInteger(record.revision) ||
      record.revision !== (current?.revision ?? 0) + 1
    )
      throw new Error("Invalid key revision");
    if (
      !Number.isSafeInteger(record.validFrom) ||
      !Number.isSafeInteger(record.validUntil) ||
      record.validUntil <= record.validFrom
    )
      throw new Error("Invalid validity interval");
    if (
      record.algorithm !==
      (record.purpose === "envelope-decryption"
        ? "X25519+ML-KEM-768"
        : "ML-DSA-65")
    )
      throw new Error("Invalid algorithm for purpose");
    this.#records.set(id, Object.freeze({ ...record }));
  }
  resolve(
    subject: string,
    purpose: BankKeyPurpose,
    handle?: string,
  ): Readonly<BankKeyRecord> {
    const record = this.#records.get(JSON.stringify([subject, purpose]));
    const now = this.now();
    if (
      !record ||
      (handle !== undefined && record.handle !== handle) ||
      record.revoked ||
      now < record.validFrom ||
      now >= record.validUntil
    )
      throw new Error("Key unavailable for subject and purpose");
    return record;
  }
}

/** Process-local educational provider. The owning process can access its memory. */
export class SoftwareBankKeyProvider {
  readonly #signing = new Map<string, Uint8Array>();
  readonly #decryption = new Map<
    string,
    ReturnType<HybridKem["generateKeyPairs"]>
  >();
  constructor(
    readonly subject: string,
    private readonly directory: BankKeyDirectory,
  ) {}
  generate(purpose: BankKeyPurpose): BankKey {
    const handle = randomUUID();
    if (purpose === "envelope-decryption") {
      const keys = kem.generateKeyPairs();
      this.#decryption.set(handle, keys);
      return {
        subject: this.subject,
        purpose,
        handle,
        algorithm: "X25519+ML-KEM-768",
        publicKey: Buffer.from(keys.kyber.publicKey).toString("base64"),
        x25519Spki: keys.x25519.publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64"),
      };
    }
    const keys = dsa.generateKeyPair("ml-dsa-65");
    this.#signing.set(handle, keys.secretKey);
    return {
      subject: this.subject,
      purpose,
      handle,
      algorithm: "ML-DSA-65",
      publicKey: Buffer.from(keys.publicKey).toString("base64"),
      x25519Spki: "",
    };
  }
  sign(
    purpose: "officer-approval" | "instruction-signing" | "ledger-spending",
    handle: string,
    bytes: Uint8Array,
  ): Uint8Array {
    this.directory.resolve(this.subject, purpose, handle);
    const key = this.#signing.get(handle);
    if (!key) throw new Error("Unknown signing handle");
    return dsa.sign(bytes, key, "ml-dsa-65").signature;
  }
  decapsulate(
    handle: string,
    ephemeral: Buffer,
    ciphertext: Uint8Array,
  ): Buffer {
    this.directory.resolve(this.subject, "envelope-decryption", handle);
    const keys = this.#decryption.get(handle);
    if (!keys) throw new Error("Unknown decryption handle");
    return kem.decapsulate(
      keys.x25519.privateKey,
      keys.kyber.secretKey,
      ephemeral,
      ciphertext,
    ).combinedKey;
  }
}
export function encapsulateForBank(
  directory: BankKeyDirectory,
  subject: string,
) {
  const record = directory.resolve(subject, "envelope-decryption");
  const publicKey = createPublicKey({
    key: Buffer.from(record.x25519Spki, "base64"),
    type: "spki",
    format: "der",
  });
  return {
    handle: record.handle,
    ...kem.encapsulate(publicKey, Buffer.from(record.publicKey, "base64")),
  };
}
