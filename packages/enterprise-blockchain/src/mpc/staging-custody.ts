import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { ML_DSA_SIZES } from "./dsa.js";
import { sealCnsaPayment } from "./cnsa-payment.js";
import type { BankKeyDirectory, BankKeyPurpose } from "./bank-keys.js";
import {
  custodyRequest,
  verifyManagedCustodyReceipt,
  verifyManagedOfficerSignature,
  type ManagedCustodyReceipt,
  type ManagedCustodyRequest,
  type ManagedCustodyTrust,
} from "./managed-custody-evidence.js";
import {
  encodeStagingApproval,
  stagingOfficerTrust,
  stagingPaymentOrder,
  STAGING_PROFILE,
  type StagingInstruction,
  type StagingStore,
  type StagingApproval,
} from "./staging-store.js";

export interface StagingPaymentRequest {
  instruction: StagingInstruction;
  approvals: StagingApproval[];
}
type StagingSigningPurpose = Exclude<
  BankKeyPurpose,
  "envelope-decryption" | "ledger-spending"
>;

export interface StagingProvider {
  readonly subject: string;
  readonly profile: typeof STAGING_PROFILE;
  sign(
    purpose: StagingSigningPurpose,
    handle: string,
    bytes: Uint8Array,
  ): Uint8Array;
  signAttestedApproval?(
    handle: string,
    bytes: Uint8Array,
    approved: ManagedCustodyTrust,
  ): { result: Uint8Array; receipt: ManagedCustodyReceipt };
  decapsulateCnsaPayment(handle: string, ciphertext: Uint8Array): Uint8Array;
}

export { encodeManagedCustodyReceipt } from "./managed-custody-evidence.js";
export type {
  ManagedCustodyIdentity,
  ManagedCustodyReceipt,
  ManagedCustodyRequest,
  ManagedCustodyTrust,
} from "./managed-custody-evidence.js";

/** The socket belongs to the bank's authenticated local managed-custody agent.
 * Operations carry opaque handles. The bridge must enforce its OS principal's
 * permitted handles and purposes and keep long-lived private keys inside custody.
 */
export class ManagedBankProvider implements StagingProvider {
  readonly profile = STAGING_PROFILE;
  readonly #trust: ManagedCustodyTrust;

  constructor(
    readonly subject: string,
    private readonly socket: string,
    private readonly directory: () => BankKeyDirectory,
    trust: ManagedCustodyTrust,
    private readonly serviceUid = process.getuid?.(),
  ) {
    if (!subject || !isAbsolute(socket))
      throw new Error(
        "Managed bank identity and absolute custody socket required",
      );
    if (
      typeof trust?.deviceId !== "string" ||
      !trust.deviceId.trim() ||
      typeof trust.firmware !== "string" ||
      !trust.firmware.trim() ||
      !(trust.publicKey instanceof Uint8Array) ||
      trust.publicKey.length !== ML_DSA_SIZES["ml-dsa-87"].publicKey
    )
      throw new Error(
        "Enrolled custody device, firmware and ML-DSA-87 attestation key required",
      );
    this.#trust = {
      deviceId: trust.deviceId,
      firmware: trust.firmware,
      publicKey: Uint8Array.from(trust.publicKey),
    };
  }
  private operation(
    purpose: BankKeyPurpose,
    handle: string,
    operation: ManagedCustodyRequest["operation"],
    bytes: Uint8Array,
    size: number,
    approved?: ManagedCustodyTrust,
  ) {
    const directory = this.directory();
    if (directory.profile !== STAGING_PROFILE)
      throw new Error("CNSA custody key directory required");
    const key = directory.resolve(this.subject, purpose, handle);
    const publicKey = Buffer.from(key.publicKey, "base64");
    if (publicKey.equals(this.#trust.publicKey))
      throw new Error("Custody attestation requires a separate key");
    if (
      approved &&
      (approved.deviceId !== this.#trust.deviceId ||
        approved.firmware !== this.#trust.firmware ||
        !Buffer.from(approved.publicKey).equals(this.#trust.publicKey))
    )
      throw new Error(
        "Custody authority differs from the signed officer roster",
      );
    const request = custodyRequest(
      key,
      operation,
      bytes,
      randomBytes(32).toString("hex"),
    );
    try {
      const path = lstatSync(this.socket),
        parent = lstatSync(dirname(this.socket));
      const trustedOwner = (uid: number) =>
        uid === 0 || uid === this.serviceUid;
      if (
        !path.isSocket() ||
        !parent.isDirectory() ||
        !trustedOwner(path.uid) ||
        !trustedOwner(parent.uid) ||
        (parent.mode & 0o022) !== 0
      )
        throw new Error("Custody socket required");
      const raw = execFileSync(
        "curl",
        [
          "--disable",
          "--silent",
          "--fail",
          "--noproxy",
          "*",
          "--max-time",
          "8",
          "--max-filesize",
          "32768",
          "--unix-socket",
          this.socket,
          "--header",
          "Content-Type: application/json",
          "--data-binary",
          "@-",
          "http://localhost/v2/operation",
        ],
        {
          input: JSON.stringify(request),
          encoding: "utf8",
          timeout: 9000,
          maxBuffer: 32768,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const reply = JSON.parse(raw) as {
        result?: unknown;
        attestation?: {
          deviceId?: unknown;
          firmware?: unknown;
          signature?: unknown;
        };
      };
      const proof = reply.attestation;
      if (
        typeof reply.result !== "string" ||
        proof?.deviceId !== this.#trust.deviceId ||
        proof.firmware !== this.#trust.firmware ||
        typeof proof.signature !== "string"
      )
        throw new Error("Missing or unapproved custody evidence");
      const result = Buffer.from(reply.result, "base64");
      if (
        result.length !== size ||
        result.toString("base64") !== reply.result ||
        !verifyManagedCustodyReceipt(
          this.#trust,
          request,
          result,
          proof.signature,
        )
      )
        throw new Error("Invalid custody result or operation receipt");
      return {
        result,
        receipt: {
          nonce: request.attestationNonce,
          signature: proof.signature,
        },
      };
    } catch {
      throw new Error("Managed custody unavailable or invalid result");
    }
  }
  sign(purpose: StagingSigningPurpose, handle: string, bytes: Uint8Array) {
    return this.operation(
      purpose,
      handle,
      "sign",
      bytes,
      ML_DSA_SIZES["ml-dsa-87"].signature,
    ).result;
  }
  signAttestedApproval(
    handle: string,
    bytes: Uint8Array,
    approved: ManagedCustodyTrust,
  ) {
    return this.operation(
      "officer-approval",
      handle,
      "sign",
      bytes,
      ML_DSA_SIZES["ml-dsa-87"].signature,
      approved,
    );
  }
  decapsulateCnsaPayment(handle: string, bytes: Uint8Array) {
    return this.operation(
      "envelope-decryption",
      handle,
      "decapsulate",
      bytes,
      32,
    ).result;
  }
}
export function signStagingApproval(
  store: StagingStore,
  provider: StagingProvider,
  instruction: StagingInstruction,
): StagingApproval {
  const policy = store.policy();
  const member = policy.officers.find((m) => m.subject === provider.subject);
  if (!member) throw new Error("Officer outside enrolled policy");
  const key = store
    .directory()
    .resolve(member.subject, "officer-approval", member.handle);
  const bytes = encodeStagingApproval(
    policy,
    member,
    stagingPaymentOrder(instruction),
  );
  const trust = stagingOfficerTrust(member);
  if (!provider.signAttestedApproval)
    throw new Error("Officer provider must supply an attested approval");
  const { result, receipt } = provider.signAttestedApproval(
    key.handle,
    bytes,
    trust,
  );
  const signature = Buffer.from(result).toString("base64");
  if (!verifyManagedOfficerSignature(trust, key, bytes, signature, receipt))
    throw new Error("Managed officer approval refused");
  return {
    subject: member.subject,
    handle: member.handle,
    policyRevision: policy.revision,
    signature,
    custodyReceipt: receipt,
  };
}
export function createStagingEnvelope(
  store: StagingStore,
  provider: StagingProvider,
  request: StagingPaymentRequest,
) {
  const { instruction } = request;
  stagingPaymentOrder(instruction);
  return sealCnsaPayment(
    store.directory(),
    provider,
    {
      sender: instruction.sender,
      recipient: instruction.recipient,
      reference: instruction.nonce,
    },
    Buffer.from(JSON.stringify(request)),
  );
}
export function receiveStagingEnvelope(
  store: StagingStore,
  provider: StagingProvider,
  expectedSender: string,
  envelope: unknown,
) {
  return store.receive(provider, expectedSender, envelope);
}
