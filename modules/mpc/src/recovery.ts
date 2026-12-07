import { createHash, randomUUID } from "node:crypto";
import { combine, split } from "shamir-secret-sharing";
import { requireCommercialPaymentProcess } from "../../shared/src/payment-process-profile.js";
import { MlDsaSigner } from "./dsa.js";

const signer = new MlDsaSigner();
const algorithm = "ml-dsa-65";
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export interface CeremonyRecord {
  id: string;
  threshold: number;
  signingPublicKey: string;
  members: { id: string; shareHash: string }[];
  signature: Uint8Array;
}

export interface CustodianShare {
  ceremonyId: string;
  custodian: string;
  bytes: Uint8Array;
}

export interface CeremonyTrust {
  /** Obtained from the ceremony operator independently of the submitted shares. */
  ceremonyId: string;
  authorityPublicKey: Uint8Array;
}

function recordMessage(record: Omit<CeremonyRecord, "signature">): Buffer {
  return Buffer.from(
    JSON.stringify([
      "custody/v1",
      algorithm,
      record.id,
      record.threshold,
      record.signingPublicKey,
      record.members.map((member) => [member.id, member.shareHash]),
    ]),
  );
}

function authentic(record: CeremonyRecord, trust: CeremonyTrust): boolean {
  return (
    trust.ceremonyId === record.id &&
    signer.verify(
      recordMessage(record),
      record.signature,
      trust.authorityPublicKey,
      algorithm,
    )
  );
}

/** Split a freshly generated ML-DSA key and certify the public key and share roster. */
export async function createSigningCeremony(
  custodians: readonly string[],
  threshold: number,
  certify: (message: Uint8Array) => Uint8Array,
): Promise<{ record: CeremonyRecord; shares: CustodianShare[] }> {
  requireCommercialPaymentProcess("Software signing ceremony");
  const roster = [...custodians];
  if (
    roster.some((id) => !id.trim()) ||
    new Set(roster).size !== roster.length
  ) {
    throw new Error("Custodians must have distinct nonempty identities");
  }
  const { publicKey, secretKey } = signer.generateKeyPair(algorithm);
  try {
    const id = randomUUID();
    const parts = await split(secretKey, roster.length, threshold);
    const shares = roster.map((custodian, i) => ({
      ceremonyId: id,
      custodian,
      bytes: parts[i]!,
    }));
    const body = {
      id,
      threshold,
      signingPublicKey: Buffer.from(publicKey).toString("hex"),
      members: shares.map((s) => ({
        id: s.custodian,
        shareHash: digest(s.bytes),
      })),
    };
    return {
      record: { ...body, signature: certify(recordMessage(body)) },
      shares,
    };
  } finally {
    secretKey.fill(0);
  }
}

function documentMessage(id: string, document: Uint8Array): Buffer {
  return Buffer.from(
    JSON.stringify(["document-commitment/v1", id, digest(document)]),
  );
}

/** Recover for one signing operation and clear the reconstructed bytes afterwards. */
export async function certifyDocument(
  record: CeremonyRecord,
  trust: CeremonyTrust,
  shares: readonly CustodianShare[],
  document: Uint8Array,
): Promise<Uint8Array> {
  requireCommercialPaymentProcess("Software document key recovery");
  if (!authentic(record, trust)) throw new Error("Untrusted ceremony");
  if (
    shares.length < record.threshold ||
    new Set(shares.map((s) => s.custodian)).size !== shares.length
  )
    throw new Error("Distinct threshold shares required");
  for (const share of shares) {
    const member = record.members.find((m) => m.id === share.custodian);
    if (
      share.ceremonyId !== record.id ||
      !member ||
      member.shareHash !== digest(share.bytes)
    )
      throw new Error("Share does not match the signed ceremony");
  }
  // Capture the approved operation and enrolled identity before recovery yields.
  const message = documentMessage(record.id, document);
  const enrolledKey = Buffer.from(record.signingPublicKey, "hex");
  const recovered = await combine(shares.map((s) => s.bytes));
  try {
    const { signature } = signer.sign(message, recovered, algorithm);
    if (!signer.verify(message, signature, enrolledKey, algorithm))
      throw new Error("Recovered key does not match ceremony");
    return signature;
  } finally {
    recovered.fill(0);
  }
}

/** Verify the ceremony authority first, then verify the recovered signer's commitment. */
export function verifyDocument(
  record: CeremonyRecord,
  trust: CeremonyTrust,
  document: Uint8Array,
  signature: Uint8Array,
): boolean {
  return (
    authentic(record, trust) &&
    signer.verify(
      documentMessage(record.id, document),
      signature,
      Buffer.from(record.signingPublicKey, "hex"),
      algorithm,
    )
  );
}
