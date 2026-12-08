import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { BankKeyDirectory, type BankKeyRecord } from "./bank-keys.js";
import { ML_DSA_SIZES, MlDsaSigner } from "./dsa.js";
import type {
  ManagedCustodyIdentity,
  ManagedCustodyTrust,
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
  }
  return { policy, active, seen, available };
}

export function readStagingBankDirectory(
  statement: StatementSync,
  registrar: Uint8Array,
  now = Date.now,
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

/** Verify authority records in the caller's consistent SQLite transaction. */
export function verifyStagingJournals(
  database: DatabaseSync,
  registrar: Uint8Array,
): void {
  readStagingBankDirectory(
    database.prepare(stagingBankJournalQuery),
    registrar,
  );
  // An authentic historical roster can remain unavailable for operations.
  readStagingPolicyHistory(
    database.prepare(stagingPolicyJournalQuery),
    registrar,
  );
  for (const row of stagingJournalRows(
    database.prepare(stagingAccountJournalQuery),
  )) {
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
  }
}
