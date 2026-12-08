import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import { paymentOrderBytes, type PaymentOrder } from "./committee-ledger.js";
import { BankKeyDirectory, type BankKeyRecord } from "./bank-keys.js";
import { openCnsaPayment, type CnsaPaymentEnvelope } from "./cnsa-payment.js";
import { ML_DSA_SIZES, MlDsaSigner } from "./dsa.js";
import { paymentSigningKeySize } from "./payment-profile.js";
import { stagingRecoveryStateSha384 } from "./staging-recovery.js";
import {
  verifyManagedOfficerSignature,
  type ManagedCustodyIdentity,
  type ManagedCustodyReceipt,
  type ManagedCustodyTrust,
} from "./managed-custody-evidence.js";

import type {
  StagingPaymentRequest,
  StagingProvider,
} from "./staging-custody.js";
export const STAGING_PROFILE = "cnsa-2.0" as const;
const dsa = new MlDsaSigner();
export interface StagingAccount {
  id: string;
  owner: string;
  cents: number;
}
export function stagingAccountBytes(a: StagingAccount) {
  if (
    typeof a.id !== "string" ||
    !a.id ||
    typeof a.owner !== "string" ||
    !a.owner ||
    !Number.isSafeInteger(a.cents) ||
    a.cents < 0
  )
    throw new Error("Invalid opening balance");
  return Buffer.from(
    JSON.stringify([
      "bank-staging-opening/v1",
      STAGING_PROFILE,
      a.id,
      a.owner,
      a.cents,
    ]),
  );
}
export interface StagingOfficer {
  subject: string;
  handle: string;
  /** Raw ML-DSA-87 attestation key in canonical Base64. Historical rosters may omit custody. */
  custody?: ManagedCustodyIdentity & { readonly publicKey: string };
}

export function stagingOfficerTrust(
  officer: StagingOfficer,
): ManagedCustodyTrust {
  const enrollment = officer.custody;
  const size = ML_DSA_SIZES["ml-dsa-87"].publicKey;
  if (
    typeof enrollment?.deviceId !== "string" ||
    !enrollment.deviceId.trim() ||
    typeof enrollment.firmware !== "string" ||
    !enrollment.firmware.trim() ||
    typeof enrollment.publicKey !== "string" ||
    enrollment.publicKey.length !== 4 * Math.ceil(size / 3)
  )
    throw new Error("Officer requires a registrar-enrolled custody authority");
  const publicKey = Buffer.from(enrollment.publicKey, "base64");
  if (
    publicKey.length !== size ||
    publicKey.toString("base64") !== enrollment.publicKey
  )
    throw new Error("Invalid enrolled officer attestation key");
  return {
    deviceId: enrollment.deviceId,
    firmware: enrollment.firmware,
    publicKey,
  };
}
export interface StagingPolicy {
  revision: number;
  officers: StagingOfficer[];
}
export interface StagingInstruction {
  sender: string;
  recipient: string;
  beneficiary: string;
  cents: number;
  nonce: string;
  expiresAt: number;
}
export interface StagingApproval extends Pick<
  StagingOfficer,
  "subject" | "handle"
> {
  policyRevision: number;
  signature: string;
  custodyReceipt: ManagedCustodyReceipt;
}
export function encodeStagingPolicy(p: StagingPolicy) {
  const hasCustody = p.officers.some(
    (officer) => officer.custody !== undefined,
  );
  return Buffer.from(
    JSON.stringify([
      hasCustody ? "bank-approval-policy/v2" : "bank-approval-policy/v1",
      STAGING_PROFILE,
      p.revision,
      p.officers.map(({ subject, handle, custody }) =>
        custody === undefined
          ? [subject, handle]
          : [
              subject,
              handle,
              custody?.deviceId,
              custody?.firmware,
              custody?.publicKey,
            ],
      ),
    ]),
  );
}
function advanceOfficerAttestations(
  policy: StagingPolicy,
  previouslyActive: ReadonlyMap<string, string>,
  seen: Set<string>,
) {
  const active = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const officer of policy.officers) {
    if (officer.custody === undefined) continue;
    const publicKey = stagingOfficerTrust(officer).publicKey;
    const fingerprint = createHash("sha384").update(publicKey).digest("hex");
    if (
      (seen.has(fingerprint) &&
        previouslyActive.get(fingerprint) !== officer.subject) ||
      active.has(fingerprint) ||
      conflicts.has(fingerprint)
    ) {
      active.delete(fingerprint);
      conflicts.add(fingerprint);
    } else {
      active.set(fingerprint, officer.subject);
    }
    seen.add(fingerprint);
  }
  return { active, available: conflicts.size === 0 };
}

export function stagingPaymentOrder(i: StagingInstruction): PaymentOrder {
  for (const field of [i.sender, i.recipient, i.beneficiary, i.nonce])
    if (typeof field !== "string" || !field || field.length > 256)
      throw new Error("Invalid payment identity or nonce");
  const commitment = JSON.stringify([
    "staging-payment/v1",
    STAGING_PROFILE,
    i.sender,
    i.recipient,
    i.beneficiary,
    i.cents,
    i.nonce,
    i.expiresAt,
  ]);
  const order: PaymentOrder = {
    source: i.sender,
    beneficiary: i.beneficiary,
    currency: "EUR",
    cents: i.cents,
    nonce: i.nonce,
    expiresAt: i.expiresAt,
    instructionHash: createHash("sha384").update(commitment).digest("hex"),
  };
  paymentOrderBytes(order, STAGING_PROFILE);
  return order;
}
export interface StagingSettlementReceipt {
  readonly receipt: string;
  readonly signingHandle: string;
  readonly keyRevision: number;
  readonly signature: string;
}

function stagingReceiptBytes(
  recipient: string,
  proof: Omit<StagingSettlementReceipt, "signature">,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "bank-staging-settlement-receipt/v1",
      STAGING_PROFILE,
      recipient,
      proof.receipt,
      proof.signingHandle,
      proof.keyRevision,
    ]),
  );
}

/** Authenticate the receiver's local posting using the sender's trusted directory. */
export function verifyStagingReceipt(
  directory: BankKeyDirectory,
  instruction: StagingInstruction,
  reply: unknown,
): string {
  if (directory.profile !== STAGING_PROFILE)
    throw new Error("CNSA settlement receipt directory required");
  const expected = createHash("sha384")
    .update(
      paymentOrderBytes(stagingPaymentOrder(instruction), STAGING_PROFILE),
    )
    .digest("hex");
  if (
    !reply ||
    typeof reply !== "object" ||
    !("receipt" in reply) ||
    reply.receipt !== expected ||
    !("signingHandle" in reply) ||
    typeof reply.signingHandle !== "string" ||
    !("keyRevision" in reply) ||
    typeof reply.keyRevision !== "number" ||
    !("signature" in reply) ||
    typeof reply.signature !== "string" ||
    reply.signature.length !==
      4 * Math.ceil(ML_DSA_SIZES["ml-dsa-87"].signature / 3)
  )
    throw new Error("Missing or mismatched settlement receipt");
  const key = directory.resolve(
    instruction.recipient,
    "settlement-receipt",
    reply.signingHandle,
  );
  const proof = {
    receipt: expected,
    signingHandle: reply.signingHandle,
    keyRevision: reply.keyRevision,
  };
  const signature = Buffer.from(reply.signature, "base64");
  if (
    key.revision !== proof.keyRevision ||
    signature.toString("base64") !== reply.signature ||
    !dsa.verify(
      stagingReceiptBytes(instruction.recipient, proof),
      signature,
      Buffer.from(key.publicKey, "base64"),
      "ml-dsa-87",
    )
  )
    throw new Error("Invalid settlement receipt signature");
  return expected;
}

function signStagingReceipt(
  directory: BankKeyDirectory,
  provider: StagingProvider,
  receipt: string,
): StagingSettlementReceipt {
  const key = directory.resolve(provider.subject, "settlement-receipt");
  const proof = {
    receipt,
    signingHandle: key.handle,
    keyRevision: key.revision,
  };
  const bytes = stagingReceiptBytes(provider.subject, proof);
  const signature = provider.sign("settlement-receipt", key.handle, bytes);
  if (
    !dsa.verify(
      bytes,
      signature,
      Buffer.from(key.publicKey, "base64"),
      "ml-dsa-87",
    )
  )
    throw new Error("Invalid settlement receipt signature");
  directory.resolve(provider.subject, "settlement-receipt", key.handle);
  return { ...proof, signature: Buffer.from(signature).toString("base64") };
}

export function encodeStagingApproval(
  p: StagingPolicy,
  m: StagingOfficer,
  order: PaymentOrder,
) {
  return Buffer.from(
    JSON.stringify([
      "bank-staging-approval/v1",
      encodeStagingPolicy(p).toString("base64"),
      m.subject,
      m.handle,
      paymentOrderBytes(order, STAGING_PROFILE).toString("base64"),
    ]),
  );
}

export interface StagingReceiverAdmission {
  readonly generation: number;
  readonly stateSha384: string;
}

const receiverFenceSha384 = (token: string) =>
  createHash("sha384").update(Buffer.from(token, "hex")).digest("hex");

/** One local SQLite filesystem. Receiver admission and settlement use the same write lock. */
export class StagingStore {
  readonly #db: DatabaseSync;
  readonly #root: Buffer;
  readonly #enrollments: StatementSync;
  readonly #policies: StatementSync;
  readonly #receiverAdmission: StatementSync;
  #writerFence?: string;
  constructor(
    file: string,
    registrarPublicKey: Buffer,
    private readonly now = Date.now,
  ) {
    if (
      !isAbsolute(file) ||
      registrarPublicKey.length !== paymentSigningKeySize(STAGING_PROFILE)
    )
      throw new Error("Persistent database and enrolled registrar required");
    this.#root = Buffer.from(registrarPublicKey);
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec(`PRAGMA busy_timeout=5000;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS st_anchor(id INTEGER PRIMARY KEY CHECK(id=1), key TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS st_bank(id INTEGER PRIMARY KEY, subject TEXT NOT NULL,purpose TEXT NOT NULL, revision INTEGER NOT NULL,handle TEXT NOT NULL, record TEXT NOT NULL,signature TEXT NOT NULL, UNIQUE(subject,purpose,revision));
        CREATE TABLE IF NOT EXISTS st_policy(revision INTEGER PRIMARY KEY, document TEXT NOT NULL, signature TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS st_account(id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL,cents INTEGER NOT NULL CHECK(cents>=0),opening TEXT NOT NULL,signature TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS st_posting(nonce TEXT PRIMARY KEY NOT NULL,receipt TEXT NOT NULL,order_bytes TEXT NOT NULL,policy_revision INTEGER NOT NULL,approvals TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS st_receiver_fence(id INTEGER PRIMARY KEY CHECK(id=1),generation INTEGER NOT NULL CHECK(generation>0),fence_sha384 TEXT);`);
      // Keep the statement alive for the full lifetime of its SQLite iterators.
      this.#enrollments = this.#db.prepare(
        "SELECT record,signature FROM st_bank ORDER BY id",
      );
      this.#policies = this.#db.prepare(
        "SELECT revision,document,signature FROM st_policy ORDER BY revision",
      );
      this.#receiverAdmission = this.#db.prepare(
        "SELECT generation,fence_sha384 FROM st_receiver_fence WHERE id=1",
      );
      this.#db
        .prepare("INSERT OR IGNORE INTO st_anchor VALUES(1,?)")
        .run(this.#root.toString("base64"));
      if (
        this.#db.prepare("SELECT key FROM st_anchor WHERE id=1").get()?.key !==
        this.#root.toString("base64")
      )
        throw new Error("Registrar trust anchor mismatch");
    } catch (e) {
      this.close();
      throw e;
    }
  }
  close() {
    this.#db.close();
  }
  private transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = work();
      this.#db.exec("COMMIT");
      return value;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
  directory(): BankKeyDirectory {
    return BankKeyDirectory.fromStrictJournal(
      this.#root,
      this.signedEnrollments(),
      this.now,
    );
  }
  private *signedEnrollments(): Iterable<readonly [BankKeyRecord, Uint8Array]> {
    for (const row of this.#enrollments.iterate())
      yield [
        JSON.parse(String(row.record)) as BankKeyRecord,
        Buffer.from(String(row.signature), "base64"),
      ];
  }
  enroll(record: BankKeyRecord, signature: string) {
    this.transaction(() => {
      if (
        !record.subject ||
        !record.handle ||
        ![
          "instruction-signing",
          "envelope-decryption",
          "officer-approval",
          "settlement-receipt",
        ].includes(record.purpose) ||
        typeof record.revoked !== "boolean"
      )
        throw new Error("Invalid staged bank enrollment");
      const directory = this.directory();
      directory.publish(record, Buffer.from(signature, "base64"));
      this.#db
        .prepare(
          "INSERT INTO st_bank(subject,purpose,revision,handle,record,signature) VALUES(?,?,?,?,?,?)",
        )
        .run(
          record.subject,
          record.purpose,
          record.revision,
          record.handle,
          JSON.stringify(record),
          signature,
        );
    });
  }
  setPolicy(policy: StagingPolicy, signature: string) {
    this.transaction(() => {
      const history = this.signedPolicyHistory();
      if (
        !Number.isSafeInteger(policy.revision) ||
        policy.revision !== (history.policy?.revision ?? 0) + 1
      )
        throw new Error("Stale approval policy revision");
      this.verifyPolicy(policy, signature);
      this.members(policy, this.directory());
      if (
        !advanceOfficerAttestations(policy, history.active, history.seen)
          .available
      )
        throw new Error("Retired or reassigned officer attestation key");
      this.#db
        .prepare("INSERT INTO st_policy VALUES(?,?,?)")
        .run(policy.revision, JSON.stringify(policy), signature);
    });
  }
  policy(): StagingPolicy {
    const history = this.signedPolicyHistory();
    if (!history.policy) throw new Error("No approval policy enrolled");
    if (!history.available)
      throw new Error("Retired or reassigned officer attestation key");
    return history.policy;
  }
  private verifyPolicy(policy: StagingPolicy, signature: string): void {
    if (
      !dsa.verify(
        encodeStagingPolicy(policy),
        Buffer.from(signature, "base64"),
        this.#root,
        "ml-dsa-87",
      )
    )
      throw new Error("Untrusted approval policy");
  }
  private signedPolicyHistory() {
    let policy: StagingPolicy | undefined;
    let active = new Map<string, string>();
    let available = true;
    const seen = new Set<string>();
    for (const row of this.#policies.iterate()) {
      const next = JSON.parse(String(row.document)) as StagingPolicy;
      if (
        next.revision !== row.revision ||
        next.revision !== (policy?.revision ?? 0) + 1
      )
        throw new Error("Invalid signed approval policy history revision");
      this.verifyPolicy(next, String(row.signature));
      ({ active, available } = advanceOfficerAttestations(next, active, seen));
      policy = next;
    }
    return { policy, active, seen, available };
  }
  private members(policy: StagingPolicy, directory: BankKeyDirectory) {
    if (
      policy.officers.length !== 3 ||
      new Set(policy.officers.map((m) => m.subject)).size !== 3
    )
      throw new Error("Three distinct officers required");
    const members = policy.officers.map((officer) => ({
      officer,
      key: directory.resolve(
        officer.subject,
        "officer-approval",
        officer.handle,
      ),
      trust: stagingOfficerTrust(officer),
    }));
    const keys = members.flatMap(({ key, trust }) => [
      key.publicKey,
      Buffer.from(trust.publicKey).toString("base64"),
    ]);
    if (new Set(keys).size !== keys.length)
      throw new Error(
        "Independent officer signing and attestation keys required",
      );
    return members;
  }
  openAccount(account: StagingAccount, signature: string) {
    const bytes = stagingAccountBytes(account);
    if (
      !dsa.verify(
        bytes,
        Buffer.from(signature, "base64"),
        this.#root,
        "ml-dsa-87",
      )
    )
      throw new Error("Untrusted account opening");
    this.transaction(() => {
      const prior = this.#db
        .prepare("SELECT opening FROM st_account WHERE id=?")
        .get(account.id);
      if (prior) {
        if (prior.opening !== bytes.toString())
          throw new Error("Conflicting account opening");
        return;
      }
      this.#db
        .prepare("INSERT INTO st_account VALUES(?,?,?,?,?)")
        .run(
          account.id,
          account.owner,
          account.cents,
          bytes.toString(),
          signature,
        );
    });
  }
  balance(id: string) {
    return Number(this.account(id).cents);
  }
  private account(id: string) {
    const a = this.#db
      .prepare("SELECT owner,cents FROM st_account WHERE id=?")
      .get(id);
    if (!a) throw new Error("Unknown staging account");
    return a;
  }
  /** Admit a new local writer group against the independently approved state. */
  activateReceiver(admission: StagingReceiverAdmission): string {
    if (
      !Number.isSafeInteger(admission?.generation) ||
      admission.generation < 1 ||
      typeof admission.stateSha384 !== "string" ||
      !/^[a-f0-9]{96}$/.test(admission.stateSha384)
    )
      throw new Error(
        "Receiver admission requires a generation and approved settlement state",
      );

    const token = randomBytes(32).toString("hex");
    const fence = receiverFenceSha384(token);
    this.transaction(() => {
      const current = this.#receiverAdmission.get()?.generation ?? 0;
      if (typeof current !== "number" || admission.generation <= current)
        throw new Error("Receiver admission generation must advance");
      if (
        stagingRecoveryStateSha384(this.#db, this.#root) !==
        admission.stateSha384
      )
        throw new Error(
          "Receiver database differs from the approved settlement state",
        );
      this.#db
        .prepare(
          "INSERT INTO st_receiver_fence VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,fence_sha384=excluded.fence_sha384",
        )
        .run(admission.generation, fence);
    });
    this.#writerFence = fence;
    return token;
  }

  /** Join an already admitted writer group using its protected handoff token. */
  attachReceiver(token: string): void {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
      throw new Error("Receiver writer fence token required");
    const fence = receiverFenceSha384(token);
    if (this.#receiverAdmission.get()?.fence_sha384 !== fence)
      throw new Error("Receiver writer was superseded");
    this.#writerFence = fence;
  }

  #requireReceiver(): void {
    if (!this.#writerFence)
      throw new Error("Receiver writer admission required");
    if (this.#receiverAdmission.get()?.fence_sha384 !== this.#writerFence)
      throw new Error("Receiver writer was superseded");
  }

  receive(provider: StagingProvider, expectedSender: string, input: unknown) {
    this.#requireReceiver();
    if (!input || typeof input !== "object")
      throw new Error("Missing payment envelope");
    const envelope = input as CnsaPaymentEnvelope;
    const bytes = openCnsaPayment(
      this.directory(),
      provider,
      {
        sender: expectedSender,
        recipient: provider.subject,
        reference: envelope.reference,
      },
      envelope,
    );
    const request = JSON.parse(bytes.toString()) as StagingPaymentRequest;
    return this.#settle(
      provider,
      envelope,
      request.instruction,
      request.approvals,
    );
  }
  #settle(
    provider: StagingProvider,
    envelope: CnsaPaymentEnvelope,
    instruction: StagingInstruction,
    approvals: StagingApproval[],
  ): StagingSettlementReceipt {
    return this.transaction(() => {
      this.#requireReceiver();
      if (
        instruction.sender !== envelope.sender ||
        instruction.recipient !== envelope.recipient ||
        instruction.nonce !== envelope.reference
      )
        throw new Error("Payment route mismatch");
      const directory = this.directory();
      directory.resolve(
        instruction.sender,
        "instruction-signing",
        envelope.signingHandle,
      );
      directory.resolve(
        instruction.recipient,
        "envelope-decryption",
        envelope.recipientHandle,
      );
      const order = stagingPaymentOrder(instruction);
      const bytes = paymentOrderBytes(order, STAGING_PROFILE);
      const receipt = createHash("sha384").update(bytes).digest("hex");
      const existing = this.#db
        .prepare("SELECT receipt FROM st_posting WHERE nonce=?")
        .get(order.nonce);
      if (existing) {
        if (existing.receipt !== receipt) throw new Error("Nonce already used");
        return signStagingReceipt(directory, provider, receipt);
      }
      const policy = this.policy();
      const officers = this.members(policy, directory);
      if (!Array.isArray(approvals) || approvals.length !== officers.length)
        throw new Error("Three independent approvals required");
      for (const { officer, key, trust } of officers) {
        const approval = approvals.find(
          (a) => a?.subject === officer.subject && a.handle === officer.handle,
        );
        if (
          !approval ||
          approval.policyRevision !== policy.revision ||
          !verifyManagedOfficerSignature(
            trust,
            key,
            encodeStagingApproval(policy, officer, order),
            approval.signature,
            approval.custodyReceipt,
          )
        )
          throw new Error("Officer approval refused");
      }
      if (this.now() >= order.expiresAt) throw new Error("Expired payment");
      const source = this.account(order.source),
        beneficiary = this.account(order.beneficiary);
      if (
        source.owner !== instruction.sender ||
        beneficiary.owner !== instruction.recipient
      )
        throw new Error("Account owner mismatch");
      if (
        Number(source.cents) < order.cents ||
        !Number.isSafeInteger(Number(beneficiary.cents) + order.cents)
      )
        throw new Error("Invalid settlement balance");
      const proof = signStagingReceipt(directory, provider, receipt);
      if (this.now() >= order.expiresAt) throw new Error("Expired payment");
      const update = this.#db.prepare(
        "UPDATE st_account SET cents=cents+? WHERE id=?",
      );
      update.run(-order.cents, order.source);
      update.run(order.cents, order.beneficiary);
      this.#db
        .prepare("INSERT INTO st_posting VALUES(?,?,?,?,?)")
        .run(
          order.nonce,
          receipt,
          bytes.toString(),
          policy.revision,
          JSON.stringify(approvals),
        );
      return proof;
    });
  }
}
