import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import type { BankKeyDirectory } from "./bank-keys.js";
import { MlDsaSigner, ML_DSA_SIZES } from "./dsa.js";
import { KyberKem, ML_KEM_SIZES } from "./kyber.js";
import {
  CNSA_PAYMENT as profile,
  type PaymentProfile,
} from "./payment-profile.js";

export interface PaymentRoute {
  sender: string;
  recipient: string;
  reference: string;
}

export interface CnsaPaymentEnvelope extends PaymentRoute {
  profile: typeof profile.name;
  version: typeof profile.version;
  signature: typeof profile.signature;
  encapsulation: typeof profile.encapsulation;
  cipher: typeof profile.cipher;
  digest: typeof profile.digest;
  signingHandle: string;
  recipientHandle: string;
  kemCiphertext: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface CnsaPaymentSender {
  readonly subject: string;
  readonly profile: PaymentProfile;
  sign(
    purpose: "instruction-signing",
    handle: string,
    bytes: Uint8Array,
  ): Uint8Array;
}

export interface CnsaPaymentReceiver {
  readonly subject: string;
  readonly profile: PaymentProfile;
  decapsulateCnsaPayment(handle: string, ciphertext: Uint8Array): Uint8Array;
}

type Header = Omit<CnsaPaymentEnvelope, "iv" | "tag" | "ciphertext">;

const kem = new KyberKem();
const dsa = new MlDsaSigner();

function headerBytes(h: Header): Buffer {
  return Buffer.from(
    JSON.stringify([
      "enterprise-blockchain:payment-envelope",
      h.version,
      h.profile,
      h.signature,
      h.encapsulation,
      h.cipher,
      h.digest,
      h.sender,
      h.recipient,
      h.reference,
      h.signingHandle,
      h.recipientHandle,
      h.kemCiphertext,
    ]),
  );
}

function signatureBytes(header: Buffer, instruction: Uint8Array): Buffer {
  return Buffer.from(
    JSON.stringify([
      "enterprise-blockchain:payment-instruction",
      header.toString("base64"),
      Buffer.from(instruction).toString("base64"),
    ]),
  );
}

function aesKey(shared: Uint8Array, header: Buffer): Buffer {
  const context = createHash(profile.digest).update(header).digest();
  return Buffer.from(
    hkdfSync(profile.digest, shared, Buffer.alloc(0), context, 32),
  );
}

function decode(value: unknown, size?: number): Buffer {
  if (typeof value !== "string")
    throw new Error("Invalid payment envelope encoding");
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.toString("base64") !== value ||
    (size !== undefined && size !== bytes.length)
  )
    throw new Error("Invalid payment envelope encoding");
  return bytes;
}

/** Seal a version 2 instruction using the enrolled sender and recipient keys. */
export function sealCnsaPayment(
  directory: BankKeyDirectory,
  sender: CnsaPaymentSender,
  route: PaymentRoute,
  instruction: Uint8Array,
): CnsaPaymentEnvelope {
  if (
    directory.profile !== profile.name ||
    sender.profile !== profile.name ||
    sender.subject !== route.sender ||
    !route.reference
  )
    throw new Error("CNSA payment route or profile mismatch");
  const signer = directory.resolve(route.sender, "instruction-signing");
  const recipient = directory.resolve(route.recipient, "envelope-decryption");
  const { ciphertext, sharedSecret } = kem.encapsulate(
    decode(recipient.publicKey, ML_KEM_SIZES["ml-kem-1024"].publicKey),
    "ml-kem-1024",
  );
  const header: Header = {
    profile: profile.name,
    version: profile.version,
    signature: profile.signature,
    encapsulation: profile.encapsulation,
    cipher: profile.cipher,
    digest: profile.digest,
    sender: route.sender,
    recipient: route.recipient,
    reference: route.reference,
    signingHandle: signer.handle,
    recipientHandle: recipient.handle,
    kemCiphertext: Buffer.from(ciphertext).toString("base64"),
  };
  const aad = headerBytes(header);
  const signed = signatureBytes(aad, instruction);
  const signature = sender.sign("instruction-signing", signer.handle, signed);
  if (
    !dsa.verify(signed, signature, decode(signer.publicKey), profile.signature)
  )
    throw new Error("Enrolled signing key mismatch");
  const iv = randomBytes(12);
  const cipher = createCipheriv(profile.cipher, aesKey(sharedSecret, aad), iv, {
    authTagLength: 16,
  });
  cipher.setAAD(aad);
  const body = Buffer.concat([
    cipher.update(
      JSON.stringify([
        Buffer.from(instruction).toString("base64"),
        Buffer.from(signature).toString("base64"),
      ]),
      "utf8",
    ),
    cipher.final(),
  ]);
  return {
    ...header,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: body.toString("base64"),
  };
}

/** Release instruction bytes only after the expected route, envelope and sender authenticate. */
export function openCnsaPayment(
  directory: BankKeyDirectory,
  receiver: CnsaPaymentReceiver,
  expected: PaymentRoute,
  envelope: CnsaPaymentEnvelope,
): Buffer {
  if (
    directory.profile !== profile.name ||
    receiver.profile !== profile.name ||
    envelope.profile !== profile.name ||
    envelope.version !== profile.version ||
    envelope.signature !== profile.signature ||
    envelope.encapsulation !== profile.encapsulation ||
    envelope.cipher !== profile.cipher ||
    envelope.digest !== profile.digest ||
    envelope.sender !== expected.sender ||
    envelope.recipient !== expected.recipient ||
    envelope.recipient !== receiver.subject ||
    envelope.reference !== expected.reference ||
    !expected.reference ||
    typeof envelope.signingHandle !== "string" ||
    typeof envelope.recipientHandle !== "string"
  )
    throw new Error("CNSA payment route or profile mismatch");

  const signer = directory.resolve(
    expected.sender,
    "instruction-signing",
    envelope.signingHandle,
  );
  directory.resolve(
    expected.recipient,
    "envelope-decryption",
    envelope.recipientHandle,
  );
  const kemBytes = decode(
    envelope.kemCiphertext,
    ML_KEM_SIZES["ml-kem-1024"].ciphertext,
  );
  const iv = decode(envelope.iv, 12);
  const tag = decode(envelope.tag, 16);
  const body = decode(envelope.ciphertext);
  const aad = headerBytes(envelope);
  const shared = receiver.decapsulateCnsaPayment(
    envelope.recipientHandle,
    kemBytes,
  );
  const decipher = createDecipheriv(profile.cipher, aesKey(shared, aad), iv, {
    authTagLength: 16,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error("CNSA payment envelope authentication failed");
  }
  const decoded: unknown = JSON.parse(plaintext.toString("utf8"));
  if (!Array.isArray(decoded) || decoded.length !== 2)
    throw new Error("Invalid payment envelope payload");
  const instruction = decode(decoded[0]);
  const signature = decode(
    decoded[1],
    ML_DSA_SIZES[profile.signature].signature,
  );
  if (
    !dsa.verify(
      signatureBytes(aad, instruction),
      signature,
      decode(signer.publicKey),
      profile.signature,
    )
  )
    throw new Error("CNSA payment signature refused");
  return instruction;
}
