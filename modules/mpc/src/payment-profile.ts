import { ML_DSA_SIZES } from "./dsa.js";

const commercial = Object.freeze({
  name: "commercial",
  version: 1,
  signature: "ml-dsa-65",
  encapsulation: "X25519+ML-KEM-768",
  cipher: "aes-256-gcm",
  digest: "sha256",
} as const);

export const CNSA_PAYMENT = Object.freeze({
  name: "cnsa-2.0",
  version: 2,
  signature: "ml-dsa-87",
  encapsulation: "ML-KEM-1024",
  cipher: "aes-256-gcm",
  digest: "sha384",
} as const);

export type PaymentProfile = typeof commercial.name | typeof CNSA_PAYMENT.name;

export function paymentProfile(name: string = commercial.name) {
  switch (name) {
    case commercial.name:
      return commercial;
    case CNSA_PAYMENT.name:
      return CNSA_PAYMENT;
    default:
      throw new Error("Unknown payment profile");
  }
}

export function paymentSigningKeySize(name: PaymentProfile): number {
  return ML_DSA_SIZES[paymentProfile(name).signature].publicKey;
}
