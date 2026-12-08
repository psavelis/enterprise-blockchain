import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { BankKeyDirectory, type BankKeyRecord } from "./bank-keys.js";
import { paymentOrderBytes, type PaymentOrder } from "./committee-ledger.js";
import { ML_DSA_SIZES, MlDsaSigner } from "./dsa.js";
import {
  verifyManagedOfficerSignature,
  type ManagedCustodyIdentity,
  type ManagedCustodyTrust,
} from "./managed-custody-evidence.js";

// Older Node SQLite iterators can outlive a statement with no strong reference.
const activeJournalStatements = new Set<StatementSync>();

export function* stagingJournalRows(statement: StatementSync) {
  activeJournalStatements.add(statement);
  try {
    yield* statement.iterate();
  } finally {
    activeJournalStatements.delete(statement);
  }
}

export const stagingBankJournalQuery =
  "SELECT id,subject,purpose,revision,handle,record,signature FROM st_bank ORDER BY id";
export const stagingPolicyJournalQuery =
  "SELECT revision,document,signature FROM st_policy ORDER BY revision";
export const stagingAccountJournalQuery =
  "SELECT id,owner,cents,opening,signature FROM st_account ORDER BY id COLLATE BINARY";
export const stagingPostingJournalQuery =
  "SELECT nonce,receipt,order_bytes,policy_revision,approvals FROM st_posting ORDER BY nonce COLLATE BINARY";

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

export function advanceOfficerAttestations(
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

export function verifyStagingPolicy(
  policy: StagingPolicy,
  signature: string,
  registrar: Uint8Array,
): void {
  if (
    !dsa.verify(
      encodeStagingPolicy(policy),
      Buffer.from(signature, "base64"),
      registrar,
      "ml-dsa-87",
    )
  )
    throw new Error("Untrusted approval policy");
}
export function readStagingPolicyHistory(
  statement: StatementSync,
  registrar: Uint8Array,
  onPolicy?: (policy: StagingPolicy) => void,
) {
  let policy: StagingPolicy | undefined;
  let active = new Map<string, string>();
  let available = true;
  const seen = new Set<string>();
  for (const row of stagingJournalRows(statement)) {
    const next = JSON.parse(String(row.document)) as StagingPolicy;
    if (
      next.revision !== row.revision ||
      next.revision !== (policy?.revision ?? 0) + 1
    )
      throw new Error("Invalid signed approval policy history revision");
    verifyStagingPolicy(next, String(row.signature), registrar);
    ({ active, available } = advanceOfficerAttestations(next, active, seen));
    policy = next;
    onPolicy?.(policy);
  }
  return { policy, active, seen, available };
}

export function readStagingBankDirectory(
  statement: StatementSync,
  registrar: Uint8Array,
  now = Date.now,
  onEnrollment?: (record: BankKeyRecord) => void,
): BankKeyDirectory {
  function* signedEnrollments(): Iterable<
    readonly [BankKeyRecord, Uint8Array]
  > {
    for (const row of stagingJournalRows(statement)) {
      const record = JSON.parse(String(row.record)) as BankKeyRecord;
      if (
        row.subject !== record.subject ||
        row.purpose !== record.purpose ||
        row.revision !== record.revision ||
        row.handle !== record.handle
      )
        throw new Error(
          "Bank journal metadata differs from its signed enrollment",
        );
      yield [record, Buffer.from(String(row.signature), "base64")];
      onEnrollment?.(record);
    }
  }
  return BankKeyDirectory.fromStrictJournal(
    registrar,
    signedEnrollments(),
    now,
  );
}

export function verifyStagingOpening(
  bytes: Uint8Array,
  signature: string,
  registrar: Uint8Array,
): void {
  if (
    !dsa.verify(bytes, Buffer.from(signature, "base64"), registrar, "ml-dsa-87")
  )
    throw new Error("Untrusted account opening");
}

function readRecordedPaymentOrder(value: string): PaymentOrder {
  const fields: unknown = JSON.parse(value);
  if (!Array.isArray(fields) || fields.length !== 13)
    throw new Error("Invalid recorded payment order");
  const orderFields: readonly unknown[] = fields;
  const [
    ,
    ,
    ,
    ,
    ,
    ,
    instructionHash,
    source,
    beneficiary,
    currency,
    cents,
    nonce,
    expiresAt,
  ] = orderFields;
  if (
    typeof instructionHash !== "string" ||
    typeof source !== "string" ||
    typeof beneficiary !== "string" ||
    currency !== "EUR" ||
    typeof cents !== "number" ||
    typeof nonce !== "string" ||
    typeof expiresAt !== "number"
  )
    throw new Error("Invalid recorded payment order");
  return {
    instructionHash,
    source,
    beneficiary,
    currency,
    cents,
    nonce,
    expiresAt,
  };
}

function officerEnrollmentId(subject: string, handle: string): string {
  return JSON.stringify([subject, handle]);
}

function readRecordedApprovals(value: unknown) {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : null;
  if (!Array.isArray(parsed) || parsed.length !== 3)
    throw new Error("Recovery posting requires three independent approvals");
  const approvals: readonly unknown[] = parsed;
  return approvals.map((entry) => {
    if (!entry || typeof entry !== "object")
      throw new Error("Invalid recorded officer approval");
    const { subject, handle, policyRevision, signature, custodyReceipt } =
      entry as Record<string, unknown>;
    if (
      typeof subject !== "string" ||
      typeof handle !== "string" ||
      typeof policyRevision !== "number" ||
      typeof signature !== "string"
    )
      throw new Error("Invalid recorded officer approval");
    return { subject, handle, policyRevision, signature, custodyReceipt };
  });
}

function verifyRecordedApprovals(
  value: unknown,
  policy: StagingPolicy,
  order: PaymentOrder,
  enrollments: ReadonlyMap<string, readonly BankKeyRecord[]>,
): void {
  const approvals = readRecordedApprovals(value);
  if (
    policy.officers.length !== 3 ||
    new Set(policy.officers.map((member) => member.subject)).size !== 3
  )
    throw new Error("Recovery posting requires three distinct officers");
  // The signed policy version determines whether custody evidence was required.
  const requiresCustody = policy.officers.some(
    (member) => member.custody !== undefined,
  );
  const usedKeys = new Set<string>();
  for (const member of policy.officers) {
    const approval = approvals.find(
      (entry) =>
        entry.subject === member.subject &&
        entry.handle === member.handle &&
        entry.policyRevision === policy.revision,
    );
    if (!approval) throw new Error("Recovery officer approval refused");

    const trust = requiresCustody ? stagingOfficerTrust(member) : undefined;
    const bytes = encodeStagingApproval(policy, member, order);
    const candidates = enrollments.get(
      officerEnrollmentId(member.subject, member.handle),
    );
    const signer = candidates?.find((key) =>
      trust
        ? verifyManagedOfficerSignature(
            trust,
            key,
            bytes,
            approval.signature,
            approval.custodyReceipt,
          )
        : dsa.verify(
            bytes,
            Buffer.from(approval.signature, "base64"),
            Buffer.from(key.publicKey, "base64"),
            "ml-dsa-87",
          ),
    );
    if (!signer) throw new Error("Recovery officer approval refused");
    for (const publicKey of trust
      ? [signer.publicKey, Buffer.from(trust.publicKey).toString("base64")]
      : [signer.publicKey]) {
      if (usedKeys.has(publicKey))
        throw new Error("Recovery posting requires independent officer keys");
      usedKeys.add(publicKey);
    }
  }
}

/** Verify authority records and reconcile accounts in a consistent SQLite transaction. */
export function verifyStagingJournals(
  database: DatabaseSync,
  registrar: Uint8Array,
): void {
  const enrollments = new Map<string, BankKeyRecord[]>();
  readStagingBankDirectory(
    database.prepare(stagingBankJournalQuery),
    registrar,
    Date.now,
    (record) => {
      if (record.purpose !== "officer-approval" || record.revoked) return;
      const id = officerEnrollmentId(record.subject, record.handle);
      const records = enrollments.get(id) ?? [];
      records.push(record);
      enrollments.set(id, records);
    },
  );
  // Historical proof uses the enrolled keys and roster for the recorded posting.
  const policies = new Map<number, StagingPolicy>();
  readStagingPolicyHistory(
    database.prepare(stagingPolicyJournalQuery),
    registrar,
    (policy) => {
      policies.set(policy.revision, policy);
    },
  );
  const balances = new Map<string, { recorded: bigint; reconciled: bigint }>();
  const accounts = database.prepare(stagingAccountJournalQuery);
  accounts.setReadBigInts(true);
  for (const row of stagingJournalRows(accounts)) {
    const opening = String(row.opening);
    const fields: unknown = JSON.parse(opening);
    if (!Array.isArray(fields))
      throw new Error("Invalid signed account opening");
    const accountFields: readonly unknown[] = fields;
    const [, , id, owner, cents] = accountFields;
    if (
      typeof id !== "string" ||
      id !== row.id ||
      typeof owner !== "string" ||
      owner !== row.owner ||
      typeof cents !== "number"
    )
      throw new Error(
        "Account journal metadata differs from its signed opening",
      );
    const bytes = stagingAccountBytes({ id, owner, cents });
    if (bytes.toString() !== opening)
      throw new Error("Invalid signed account opening encoding");
    verifyStagingOpening(bytes, String(row.signature), registrar);
    if (
      typeof row.cents !== "bigint" ||
      row.cents < 0n ||
      row.cents > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new Error("Invalid recorded account balance");
    balances.set(id, { recorded: row.cents, reconciled: BigInt(cents) });
  }

  // Nonce order is deterministic for commitments, independent of settlement order.
  for (const row of stagingJournalRows(
    database.prepare(stagingPostingJournalQuery),
  )) {
    if (typeof row.order_bytes !== "string")
      throw new Error("Invalid recorded payment order");
    const order = readRecordedPaymentOrder(row.order_bytes);
    const bytes = paymentOrderBytes(order, STAGING_PROFILE);
    if (
      bytes.toString() !== row.order_bytes ||
      order.nonce !== row.nonce ||
      createHash("sha384").update(bytes).digest("hex") !== row.receipt
    )
      throw new Error(
        "Recovery posting differs from its canonical order or receipt",
      );
    const policy =
      typeof row.policy_revision === "number"
        ? policies.get(row.policy_revision)
        : undefined;
    if (!policy)
      throw new Error("Recovery posting references an unknown approval policy");
    verifyRecordedApprovals(row.approvals, policy, order, enrollments);
    const source = balances.get(order.source);
    const beneficiary = balances.get(order.beneficiary);
    if (!source || !beneficiary)
      throw new Error("Recovery posting references an unknown account");
    const cents = BigInt(order.cents);
    source.reconciled -= cents;
    beneficiary.reconciled += cents;
  }
  for (const { recorded, reconciled } of balances.values()) {
    if (recorded !== reconciled)
      throw new Error(
        "Recovery balance differs from signed openings and recorded postings",
      );
  }
}
