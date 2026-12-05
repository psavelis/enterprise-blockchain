import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { ML_DSA_SIZES, MlDsaSigner } from "./dsa.js";
import { sealCnsaPayment } from "./cnsa-payment.js";
import type { BankKeyDirectory, BankKeyPurpose } from "./bank-keys.js";
import {
  encodeStagingApproval,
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
export interface StagingProvider {
  readonly subject: string;
  readonly profile: typeof STAGING_PROFILE;
  sign(
    purpose: "instruction-signing" | "officer-approval",
    handle: string,
    bytes: Uint8Array,
  ): Uint8Array;
  decapsulateCnsaPayment(handle: string, ciphertext: Uint8Array): Uint8Array;
}

/** The socket belongs to the bank's authenticated local managed-custody agent.
 * Operations carry opaque handles. The bridge must enforce its OS principal's
 * permitted handles and purposes and keep long-lived private keys inside custody.
 */
export class ManagedBankProvider implements StagingProvider {
  readonly profile = STAGING_PROFILE;
  constructor(
    readonly subject: string,
    private readonly socket: string,
    private readonly directory: () => BankKeyDirectory,
    private readonly serviceUid = process.getuid?.(),
  ) {
    if (!subject || !isAbsolute(socket))
      throw new Error(
        "Managed bank identity and absolute custody socket required",
      );
  }
  private operation(
    purpose: BankKeyPurpose,
    handle: string,
    operation: string,
    bytes: Uint8Array,
    size: number,
  ) {
    const key = this.directory().resolve(this.subject, purpose, handle);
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
          "http://localhost/v1/operation",
        ],
        {
          input: JSON.stringify({
            operation,
            subject: this.subject,
            purpose,
            handle,
            algorithm: key.algorithm,
            input: Buffer.from(bytes).toString("base64"),
          }),
          encoding: "utf8",
          timeout: 9000,
          maxBuffer: 32768,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const reply = JSON.parse(raw) as { result?: unknown };
      if (typeof reply.result !== "string")
        throw new Error("Missing custody result");
      const result = Buffer.from(reply.result, "base64");
      if (result.length !== size || result.toString("base64") !== reply.result)
        throw new Error("Invalid custody result");
      return result;
    } catch {
      throw new Error("Managed custody unavailable or invalid result");
    }
  }
  sign(
    purpose: "instruction-signing" | "officer-approval",
    handle: string,
    bytes: Uint8Array,
  ) {
    return this.operation(
      purpose,
      handle,
      "sign",
      bytes,
      ML_DSA_SIZES["ml-dsa-87"].signature,
    );
  }
  decapsulateCnsaPayment(handle: string, bytes: Uint8Array) {
    return this.operation(
      "envelope-decryption",
      handle,
      "decapsulate",
      bytes,
      32,
    );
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
  const signature = provider.sign("officer-approval", key.handle, bytes);
  if (
    !new MlDsaSigner().verify(
      bytes,
      signature,
      Buffer.from(key.publicKey, "base64"),
      "ml-dsa-87",
    )
  )
    throw new Error("Managed signing key mismatch");
  return {
    ...member,
    policyRevision: policy.revision,
    signature: Buffer.from(signature).toString("base64"),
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
  return { receipt: store.receive(provider, expectedSender, envelope) };
}
