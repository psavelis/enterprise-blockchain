import { createHash } from "node:crypto";
import type { BankKey, BankKeyRecord, BankKeyPurpose } from "./bank-keys.js";
import { ML_DSA_SIZES, MlDsaSigner } from "./dsa.js";

export interface ManagedCustodyIdentity {
  readonly deviceId: string;
  readonly firmware: string;
}

export interface ManagedCustodyTrust extends ManagedCustodyIdentity {
  /** Independently enrolled raw ML-DSA-87 attestation public key. */
  readonly publicKey: Uint8Array;
}

export interface ManagedCustodyRequest {
  readonly operation: "sign" | "decapsulate";
  readonly subject: string;
  readonly purpose: BankKeyPurpose;
  readonly handle: string;
  readonly algorithm: BankKey["algorithm"];
  readonly keyRevision: number;
  readonly publicKeySha384: string;
  readonly attestationNonce: string;
  readonly input: string;
}

export interface ManagedCustodyReceipt {
  readonly nonce: string;
  readonly signature: string;
}

const signer = new MlDsaSigner();
const sizes = ML_DSA_SIZES["ml-dsa-87"];
const sha384 = (bytes: Uint8Array) =>
  createHash("sha384").update(bytes).digest("hex");

function signatureBytes(encoded: unknown): Buffer | undefined {
  if (
    typeof encoded !== "string" ||
    encoded.length !== 4 * Math.ceil(sizes.signature / 3)
  )
    return;
  const signature = Buffer.from(encoded, "base64");
  if (
    signature.length === sizes.signature &&
    signature.toString("base64") === encoded
  )
    return signature;
}

export function custodyRequest(
  key: Readonly<BankKeyRecord>,
  operation: ManagedCustodyRequest["operation"],
  input: Uint8Array,
  nonce: string,
): ManagedCustodyRequest {
  return {
    operation,
    subject: key.subject,
    purpose: key.purpose,
    handle: key.handle,
    algorithm: key.algorithm,
    keyRevision: key.revision,
    publicKeySha384: sha384(Buffer.from(key.publicKey, "base64")),
    attestationNonce: nonce,
    input: Buffer.from(input).toString("base64"),
  };
}

/** Canonical bytes for a custody agent's detached operation receipt. */
export function encodeManagedCustodyReceipt(
  identity: ManagedCustodyIdentity,
  request: ManagedCustodyRequest,
  output: Uint8Array,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "managed-custody-operation/v1",
      identity.deviceId,
      identity.firmware,
      request.attestationNonce,
      request.subject,
      request.operation,
      request.purpose,
      request.handle,
      request.algorithm,
      request.keyRevision,
      request.publicKeySha384,
      sha384(Buffer.from(request.input, "base64")),
      sha384(output),
    ]),
  );
}

export function verifyManagedCustodyReceipt(
  trust: ManagedCustodyTrust,
  request: ManagedCustodyRequest,
  output: Uint8Array,
  encoded: unknown,
): boolean {
  const signature = signatureBytes(encoded);
  return (
    !!signature &&
    signer.verify(
      encodeManagedCustodyReceipt(trust, request, output),
      signature,
      trust.publicKey,
      "ml-dsa-87",
    )
  );
}

export function verifyManagedOfficerSignature(
  trust: ManagedCustodyTrust,
  key: Readonly<BankKeyRecord>,
  input: Uint8Array,
  encoded: unknown,
  receipt: unknown,
): boolean {
  const signature = signatureBytes(encoded);
  if (
    !signature ||
    !receipt ||
    typeof receipt !== "object" ||
    !("nonce" in receipt) ||
    !("signature" in receipt) ||
    typeof receipt.nonce !== "string" ||
    !/^[a-f0-9]{64}$/.test(receipt.nonce)
  )
    return false;
  return (
    signer.verify(
      input,
      signature,
      Buffer.from(key.publicKey, "base64"),
      "ml-dsa-87",
    ) &&
    verifyManagedCustodyReceipt(
      trust,
      custodyRequest(key, "sign", input, receipt.nonce),
      signature,
      receipt.signature,
    )
  );
}
