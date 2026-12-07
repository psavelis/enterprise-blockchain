import {
  createCipheriv,
  createDecipheriv,
  createHash,
  KeyObject,
  randomBytes,
} from "node:crypto";
import type { BankKeyDirectory } from "./bank-keys.js";
import {
  openCnsaPayment,
  type CnsaPaymentEnvelope,
  type PaymentRoute,
} from "./cnsa-payment.js";
import { CNSA_PAYMENT } from "./payment-profile.js";

/** An independently managed archive key and its immutable key version. */
export interface CnsaPaymentArchiveKey {
  readonly id: string;
  readonly key: KeyObject;
}

/** Obtain the approved digest, key version and deadline through a trusted channel. */
export interface CnsaPaymentArchiveApproval {
  readonly sha384: string;
  readonly keyId: string;
  /** Exclusive UTC deadline as Unix milliseconds. */
  readonly retainUntil: number;
}

const magic = Buffer.from("EB-PAYMENT-ENVELOPE-ARCHIVE\u0001", "ascii");
const ivBytes = 12;
const tagBytes = 16;
const headerBytes = magic.length + ivBytes;
// The strict payment transport accepts JSON bodies up to 256 KiB.
const maxPaymentBytes = 256 * 1024;
const maxArchiveBytes = headerBytes + tagBytes + 4 + 2 * maxPaymentBytes;

function validateArchiveKey({ id, key }: CnsaPaymentArchiveKey) {
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9._-]{1,128}$/.test(id) ||
    !(key instanceof KeyObject) ||
    key.type !== "secret" ||
    key.symmetricKeySize !== 32
  )
    throw new Error("A versioned AES-256 payment archive key is required");
}

function checkRetention(retainUntil: number) {
  if (!Number.isSafeInteger(retainUntil) || retainUntil <= Date.now())
    throw new Error(
      "Payment archive retention deadline has expired or is invalid",
    );
}

const sha384 = (bytes: Uint8Array) =>
  createHash(CNSA_PAYMENT.digest).update(bytes).digest("hex");

function archiveAad(header: Buffer, keyId: string, retainUntil: number) {
  return Buffer.concat([
    header,
    Buffer.from(JSON.stringify([keyId, retainUntil])),
  ]);
}

/** Authenticate a current delivery and seal its exact wire and instruction bytes for retention. */
export function archiveCnsaPayment(
  directory: BankKeyDirectory,
  recipient: Parameters<typeof openCnsaPayment>[1],
  expected: PaymentRoute,
  wire: Uint8Array,
  archiveKey: CnsaPaymentArchiveKey,
  retainUntil: number,
): { archive: Buffer; approval: CnsaPaymentArchiveApproval } {
  const { id, key } = archiveKey;
  validateArchiveKey({ id, key });
  checkRetention(retainUntil);
  if (wire.byteLength === 0 || wire.byteLength > maxPaymentBytes)
    throw new Error("Payment archive envelope size is invalid");

  const envelopeBytes = Buffer.from(wire);
  const envelope: unknown = JSON.parse(envelopeBytes.toString("utf8"));
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope))
    throw new Error("Invalid payment envelope for archival");
  const instruction = openCnsaPayment(
    directory,
    recipient,
    expected,
    envelope as CnsaPaymentEnvelope,
  );
  return sealArchive(envelopeBytes, instruction, { id, key }, retainUntil);
}

function sealArchive(
  envelopeBytes: Buffer,
  instruction: Buffer,
  { id, key }: CnsaPaymentArchiveKey,
  retainUntil: number,
): { archive: Buffer; approval: CnsaPaymentArchiveApproval } {
  if (instruction.byteLength > maxPaymentBytes)
    throw new Error("Payment archive instruction size is invalid");
  checkRetention(retainUntil);

  const size = Buffer.alloc(4);
  size.writeUInt32BE(envelopeBytes.length);
  const iv = randomBytes(ivBytes);
  const header = Buffer.concat([magic, iv]);
  const cipher = createCipheriv(CNSA_PAYMENT.cipher, key, iv, {
    authTagLength: tagBytes,
  });
  cipher.setAAD(archiveAad(header, id, retainUntil));
  const archive = Buffer.concat([
    header,
    cipher.update(Buffer.concat([size, envelopeBytes, instruction])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    archive,
    approval: { sha384: sha384(archive), keyId: id, retainUntil },
  };
}

/** Read approved archive evidence using its archive key, independently of the live payment keys. */
export function readCnsaPaymentArchive(
  archive: Uint8Array,
  archiveKey: CnsaPaymentArchiveKey,
  approval: CnsaPaymentArchiveApproval,
): { envelope: Buffer; instruction: Buffer } {
  const { id, key } = archiveKey;
  const { keyId, retainUntil, sha384: approvedDigest } = approval;
  validateArchiveKey({ id, key });
  checkRetention(retainUntil);
  if (id !== keyId)
    throw new Error("Payment archive key does not match the approval");
  if (
    archive.byteLength <= headerBytes + tagBytes + 4 ||
    archive.byteLength > maxArchiveBytes
  )
    throw new Error("Payment archive size is invalid");

  const bytes = Buffer.from(archive);
  if (
    !/^[a-f0-9]{96}$/.test(approvedDigest) ||
    sha384(bytes) !== approvedDigest
  )
    throw new Error("Payment archive digest differs from the approval");
  if (!bytes.subarray(0, magic.length).equals(magic))
    throw new Error("Invalid payment archive format");

  const decipher = createDecipheriv(
    CNSA_PAYMENT.cipher,
    key,
    bytes.subarray(magic.length, headerBytes),
    { authTagLength: tagBytes },
  );
  decipher.setAAD(
    archiveAad(bytes.subarray(0, headerBytes), keyId, retainUntil),
  );
  decipher.setAuthTag(bytes.subarray(-tagBytes));
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([
      decipher.update(bytes.subarray(headerBytes, -tagBytes)),
      decipher.final(),
    ]);
  } catch {
    throw new Error("Payment archive authentication failed");
  }
  const envelopeSize = plaintext.readUInt32BE();
  const instructionStart = 4 + envelopeSize;
  if (
    envelopeSize === 0 ||
    envelopeSize > maxPaymentBytes ||
    instructionStart > plaintext.length ||
    plaintext.length - instructionStart > maxPaymentBytes
  )
    throw new Error("Invalid payment archive content");
  checkRetention(retainUntil);
  return {
    envelope: plaintext.subarray(4, instructionStart),
    instruction: plaintext.subarray(instructionStart),
  };
}

/** Migrate an approved archive to a different key while retaining its original deadline. */
export function rekeyCnsaPaymentArchive(
  archive: Uint8Array,
  previous: CnsaPaymentArchiveKey,
  approval: CnsaPaymentArchiveApproval,
  replacement: CnsaPaymentArchiveKey,
): { archive: Buffer; approval: CnsaPaymentArchiveApproval } {
  const current = { ...previous };
  const next = { ...replacement };
  const approved = { ...approval };
  validateArchiveKey(next);
  if (current.id === next.id)
    throw new Error("Payment archive rotation requires a new version");
  const { envelope, instruction } = readCnsaPaymentArchive(
    archive,
    current,
    approved,
  );
  if (current.key.equals(next.key))
    throw new Error("Payment archive rotation requires a different secret key");
  return sealArchive(envelope, instruction, next, approved.retainUntil);
}
