import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { MlDsaSigner } from "./dsa.js";
import { HybridKem } from "./hybrid-kem.js";
import { ML_KEM_SIZES } from "./kyber.js";
import { requireCommercialPaymentProcess } from "../../shared/src/payment-process-profile.js";
import {
  CNSA_PAYMENT,
  paymentProfile,
  paymentSigningKeySize,
  type PaymentProfile,
} from "./payment-profile.js";

export type BankKeyPurpose =
  | "instruction-signing"
  | "envelope-decryption"
  | "officer-approval"
  | "settlement-receipt"
  | "ledger-spending";
export interface BankKey {
  subject: string;
  purpose: BankKeyPurpose;
  handle: string;
  algorithm: "ML-DSA-65" | "X25519+ML-KEM-768" | "ML-DSA-87" | "ML-KEM-1024";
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
  readonly #usedHandles = new Set<string>();
  readonly #usedPublicKeys = new Set<string>();
  readonly #blockedEnrollments = new Set<string>();
  constructor(
    rootPublicKey: Uint8Array,
    private readonly now = Date.now,
    readonly profile: PaymentProfile = "commercial",
  ) {
    if (rootPublicKey.length !== paymentSigningKeySize(profile))
      throw new Error("Invalid registrar key for payment profile");
    this.#root = Uint8Array.from(rootPublicKey);
  }
  /** Rebuild from the complete signed journal. Historical conflicts cannot authorize operations. */
  static fromStrictJournal(
    rootPublicKey: Uint8Array,
    entries: Iterable<readonly [BankKeyRecord, Uint8Array]>,
    now = Date.now,
  ): BankKeyDirectory {
    const directory = new BankKeyDirectory(
      rootPublicKey,
      now,
      CNSA_PAYMENT.name,
    );
    for (const [record, signature] of entries) {
      directory.#apply(record, signature, true);
    }
    return directory;
  }

  publish(record: BankKeyRecord, signature: Uint8Array): void {
    this.#apply(record, signature, false);
  }

  #apply(
    record: BankKeyRecord,
    signature: Uint8Array,
    fromJournal: boolean,
  ): void {
    const id = JSON.stringify([record.subject, record.purpose]);
    const current = this.#records.get(id);
    if (
      !dsa.verify(
        encodeBankKeyRecord(record),
        signature,
        this.#root,
        paymentProfile(this.profile).signature,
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
    const config = paymentProfile(this.profile);
    const isEnvelope = record.purpose === "envelope-decryption";
    if (
      record.algorithm !==
      (isEnvelope ? config.encapsulation : config.signature.toUpperCase())
    )
      throw new Error("Invalid algorithm for purpose");
    if (config === CNSA_PAYMENT) {
      if (
        !record.subject ||
        !record.handle ||
        typeof record.revoked !== "boolean"
      )
        throw new Error("Invalid strict bank enrollment");
      const key = Buffer.from(record.publicKey, "base64");
      const size = isEnvelope
        ? ML_KEM_SIZES["ml-kem-1024"].publicKey
        : paymentSigningKeySize(this.profile);
      if (
        key.length !== size ||
        key.toString("base64") !== record.publicKey ||
        record.x25519Spki !== ""
      )
        throw new Error("Invalid key encoding for payment profile");
      const fingerprint = createHash("sha384").update(key).digest("hex");
      const problem = this.#custodyHistoryError(record, current, fingerprint);
      if (problem && !fromJournal) throw new Error(problem);
      if (problem) this.#blockedEnrollments.add(id);
      else this.#blockedEnrollments.delete(id);
      this.#usedHandles.add(record.handle);
      this.#usedPublicKeys.add(fingerprint);
    }
    this.#records.set(id, Object.freeze({ ...record }));
  }
  #custodyHistoryError(
    record: BankKeyRecord,
    current: Readonly<BankKeyRecord> | undefined,
    fingerprint: string,
  ): string | undefined {
    if (record.revoked) {
      if (!current || current.handle !== record.handle)
        return "Revocation requires current custody handle";
      if (current.revoked || current.publicKey !== record.publicKey)
        return "Retired or reused custody handle";
      return;
    }
    if (this.#usedHandles.has(record.handle))
      return "Retired or reused custody handle";
    if (this.#usedPublicKeys.has(fingerprint))
      return "Retired or reused custody public key";
  }

  resolve(
    subject: string,
    purpose: BankKeyPurpose,
    handle?: string,
  ): Readonly<BankKeyRecord> {
    const id = JSON.stringify([subject, purpose]);
    const record = this.#records.get(id);
    const now = this.now();
    if (
      !record ||
      (handle !== undefined && record.handle !== handle) ||
      record.revoked ||
      this.#blockedEnrollments.has(id) ||
      now < record.validFrom ||
      now >= record.validUntil
    )
      throw new Error("Key unavailable for subject and purpose");
    return record;
  }
}

/** Process-local bank custody for the commercial profile. */
export class SoftwareBankKeyProvider {
  readonly #signing = new Map<string, Uint8Array>();
  readonly #decryption = new Map<
    string,
    ReturnType<HybridKem["generateKeyPairs"]>
  >();
  constructor(
    readonly subject: string,
    private readonly directory: BankKeyDirectory,
  ) {
    this.requireCommercialCustody();
  }

  private requireCommercialCustody(): void {
    requireCommercialPaymentProcess("Software bank custody");
    if (this.directory.profile !== "commercial")
      throw new Error(
        "Software bank custody is unavailable in the strict payment profile",
      );
  }

  get profile(): PaymentProfile {
    return this.directory.profile;
  }
  generate(purpose: BankKeyPurpose): BankKey {
    this.requireCommercialCustody();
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
    purpose: Exclude<BankKeyPurpose, "envelope-decryption">,
    handle: string,
    bytes: Uint8Array,
  ): Uint8Array {
    this.requireCommercialCustody();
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
    this.requireCommercialCustody();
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
  requireCommercialPaymentProcess("Commercial bank encapsulation");
  if (directory.profile !== "commercial")
    throw new Error("Commercial payment profile required");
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
