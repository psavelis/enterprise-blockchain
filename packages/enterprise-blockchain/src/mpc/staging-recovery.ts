import {
  createCipheriv,
  createDecipheriv,
  createHash,
  KeyObject,
  randomBytes,
} from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { paymentSigningKeySize } from "./payment-profile.js";
import {
  stagingAccountJournalQuery,
  stagingBankJournalQuery,
  stagingJournalRows,
  stagingPolicyJournalQuery,
  verifyStagingJournals,
} from "./staging-journal.js";

/** An operator-managed, dedicated AES-256 backup key and its immutable key version. */
export interface StagingBackupKey {
  id: string;
  key: KeyObject;
}

const archiveMagic = Buffer.from("EB-PAYMENT-BACKUP\u0001", "ascii");
const ivSize = 12;
const tagSize = 16;
const headerSize = archiveMagic.length + ivSize;
// Maximum per-invocation GCM plaintext length in bytes (NIST SP 800-38D, section 5.2.1.1).
const maxSnapshotSize = 2 ** 36 - 32;

function validateBackupKey({ id, key }: StagingBackupKey) {
  if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(id))
    throw new Error("Recovery requires a valid backup key ID");
  if (
    !(key instanceof KeyObject) ||
    key.type !== "secret" ||
    key.symmetricKeySize !== 32
  )
    throw new Error("Recovery requires a 256-bit secret backup key");
}

function validateGcmPayload(size: number) {
  if (size <= 0 || size > maxSnapshotSize)
    throw new Error("Recovery archive payload size is invalid");
}

function verifyRegistrar(db: DatabaseSync, registrarPublicKey: Uint8Array) {
  if (
    registrarPublicKey.length !== paymentSigningKeySize("cnsa-2.0") ||
    db.prepare("SELECT key FROM st_anchor WHERE id=1").get()?.key !==
      Buffer.from(registrarPublicKey).toString("base64")
  )
    throw new Error("Recovery registrar trust anchor mismatch");
}

async function digest(file: string) {
  const hash = createHash("sha384");
  for await (const chunk of createReadStream(file))
    hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function sync(file: string, flags: "r" | "r+") {
  const handle = openSync(file, flags);
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

async function publishSnapshot(
  destination: string,
  prepare: (temporary: string) => Promise<string>,
): Promise<string> {
  if (!isAbsolute(destination))
    throw new Error("Recovery destination must be an absolute path");
  if (
    ["", "-journal", "-wal", "-shm"].some((suffix) =>
      lstatSync(destination + suffix, { throwIfNoEntry: false }),
    )
  )
    throw new Error("Recovery destination or a SQLite sidecar already exists");

  const parent = dirname(destination);
  const scratch = mkdtempSync(join(parent, ".payment-recovery-"));
  const temporary = join(scratch, "snapshot.sqlite");
  try {
    const sha384 = await prepare(temporary);
    chmodSync(temporary, 0o600);
    sync(temporary, "r+");
    // A same-filesystem exclusive link publishes the verified file without replacing any existing database.
    linkSync(temporary, destination);
    sync(parent, "r");
    return sha384;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function takeSnapshot(
  database: string,
  temporary: string,
  registrarPublicKey: Uint8Array,
) {
  const source = new DatabaseSync(database, { readOnly: true });
  try {
    source.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
    verifyRegistrar(source, registrarPublicKey);
    source.prepare("VACUUM INTO ?").run(temporary);
  } finally {
    source.close();
  }
}

const recoveryStateTables = [
  ["enrollments", stagingBankJournalQuery],
  ["rosters", stagingPolicyJournalQuery],
  ["accounts", stagingAccountJournalQuery],
  [
    "postings",
    "SELECT nonce,receipt,order_bytes,policy_revision,approvals FROM st_posting ORDER BY nonce COLLATE BINARY",
  ],
] as const;

function encodeStateValue(value: SQLOutputValue) {
  if (typeof value === "bigint") return ["integer", value.toString()];
  if (value instanceof Uint8Array)
    return ["blob", Buffer.from(value).toString("base64")];
  return value;
}

/** @internal Caller holds a consistent read or write transaction. */
export function stagingRecoveryStateSha384(
  database: DatabaseSync,
  registrarPublicKey: Uint8Array,
): string {
  verifyRegistrar(database, registrarPublicKey);
  if (database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
    throw new Error("Recovery snapshot failed SQLite consistency validation");
  const hash = createHash("sha384");
  hash.update(
    JSON.stringify([
      "staging-recovery-state/v1",
      Buffer.from(registrarPublicKey).toString("base64"),
    ]) + "\n",
  );
  for (const [name, query] of recoveryStateTables) {
    hash.update(JSON.stringify(["table", name]) + "\n");
    const statement = database.prepare(query);
    statement.setReadBigInts(true);
    for (const row of stagingJournalRows(statement)) {
      const columns = Object.keys(row)
        .sort()
        .map((column) => [column, encodeStateValue(row[column]!)]);
      hash.update(JSON.stringify(columns) + "\n");
    }
  }
  return hash.digest("hex");
}

function readSnapshot<T>(file: string, read: (database: DatabaseSync) => T): T {
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.exec("PRAGMA busy_timeout=5000; BEGIN");
    return read(reader);
  } finally {
    reader.close();
  }
}

/** Read the logical state of a reconciled ledger under one SQLite read transaction. */
export function readStagingRecoveryStateSha384(
  database: string,
  registrarPublicKey: Uint8Array,
): string {
  requireAbsoluteSource(database);
  return readSnapshot(database, (reader) =>
    stagingRecoveryStateSha384(reader, registrarPublicKey),
  );
}

function fenceRecoveredWriter(temporary: string) {
  // The private restore copy may inherit a read-only source mode.
  chmodSync(temporary, 0o600);
  const database = new DatabaseSync(temporary);
  try {
    const hasFence = database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='st_receiver_fence'",
      )
      .get();
    if (!hasFence) return;
    // The destination is published as a standalone SQLite file.
    if (
      database.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !==
      "delete"
    )
      throw new Error(
        "Recovery could not finalize the replacement writer fence",
      );
    database.exec(
      "PRAGMA synchronous=FULL; UPDATE st_receiver_fence SET fence_sha384=NULL WHERE id=1",
    );
  } finally {
    database.close();
  }
}

function validateSnapshot(
  temporary: string,
  registrarPublicKey: Uint8Array,
  expectedStateSha384: string,
) {
  readSnapshot(temporary, (reader) => {
    if (
      stagingRecoveryStateSha384(reader, registrarPublicKey) !==
      expectedStateSha384
    )
      throw new Error(
        "Recovery snapshot differs from the independently approved settlement state",
      );
    verifyStagingJournals(reader, registrarPublicKey);
  });
}

function requireAbsoluteSource(source: string) {
  if (!isAbsolute(source))
    throw new Error("Recovery source must be an absolute path");
}

function requireApprovedDigest(
  expectedSha384: string,
  label = "SHA-384 digest",
) {
  if (
    typeof expectedSha384 !== "string" ||
    !/^[a-f0-9]{96}$/.test(expectedSha384)
  )
    throw new Error("Recovery requires the independently approved " + label);
}

async function verifyDigest(file: string, expectedSha384: string) {
  const sha384 = await digest(file);
  if (sha384 !== expectedSha384)
    throw new Error(
      "Recovery snapshot differs from the independently approved digest",
    );
  return sha384;
}

/** Take a consistent SQLite snapshot. Record the returned digest in the independently protected recovery log. */
export function createStagingBackup(
  database: string,
  destination: string,
  registrarPublicKey: Uint8Array,
): Promise<string> {
  requireAbsoluteSource(database);
  return publishSnapshot(destination, async (temporary) => {
    takeSnapshot(database, temporary, registrarPublicKey);
    return digest(temporary);
  });
}

/** Restore the approved snapshot only if it matches the independently pinned ledger state. */
export function restoreStagingBackup(
  backup: string,
  destination: string,
  registrarPublicKey: Uint8Array,
  expectedSha384: string,
  expectedStateSha384: string,
): Promise<string> {
  requireAbsoluteSource(backup);
  requireApprovedDigest(expectedSha384);
  requireApprovedDigest(expectedStateSha384, "settlement state SHA-384");
  return publishSnapshot(destination, async (temporary) => {
    copyFileSync(backup, temporary);
    const sha384 = await verifyDigest(temporary, expectedSha384);
    validateSnapshot(temporary, registrarPublicKey, expectedStateSha384);
    fenceRecoveredWriter(temporary);
    return sha384;
  });
}

/** Write an authenticated archive. Record the returned ciphertext digest and the key ID through the recovery trust channel. */
export function createEncryptedStagingBackup(
  database: string,
  destination: string,
  registrarPublicKey: Uint8Array,
  { id, key }: StagingBackupKey,
): Promise<string> {
  requireAbsoluteSource(database);
  validateBackupKey({ id, key });
  return publishSnapshot(destination, async (temporary) => {
    // Keep plaintext on the source database volume, even when the archive goes elsewhere.
    const scratch = mkdtempSync(join(dirname(database), ".payment-recovery-"));
    const snapshot = join(scratch, "snapshot.sqlite");
    try {
      takeSnapshot(database, snapshot, registrarPublicKey);
      validateGcmPayload(statSync(snapshot).size);
      const iv = randomBytes(ivSize);
      const header = Buffer.concat([archiveMagic, iv]);
      const cipher = createCipheriv("aes-256-gcm", key, iv, {
        authTagLength: tagSize,
      });
      cipher.setAAD(Buffer.concat([header, Buffer.from(id, "ascii")]));
      writeFileSync(temporary, header, { flag: "wx", mode: 0o600 });
      await pipeline(
        createReadStream(snapshot),
        cipher,
        createWriteStream(temporary, { flags: "a" }),
      );
      appendFileSync(temporary, cipher.getAuthTag());
      return await digest(temporary);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

/** Restore an archive with the approved ciphertext, key ID and independent ledger checkpoint. */
export function restoreEncryptedStagingBackup(
  backup: string,
  destination: string,
  registrarPublicKey: Uint8Array,
  expectedSha384: string,
  { id, key }: StagingBackupKey,
  expectedStateSha384: string,
): Promise<string> {
  requireAbsoluteSource(backup);
  requireApprovedDigest(expectedSha384);
  requireApprovedDigest(expectedStateSha384, "settlement state SHA-384");
  validateBackupKey({ id, key });
  return publishSnapshot(destination, async (temporary) => {
    // Verify and decrypt the same private copy even if the source path is replaced.
    const archive = join(dirname(temporary), "archive");
    copyFileSync(backup, archive);
    const payloadSize = statSync(archive).size - headerSize - tagSize;
    validateGcmPayload(payloadSize);
    const sha384 = await verifyDigest(archive, expectedSha384);

    const header = Buffer.alloc(headerSize);
    const tag = Buffer.alloc(tagSize);
    const handle = openSync(archive, "r");
    try {
      if (
        readSync(handle, header, 0, headerSize, 0) !== headerSize ||
        !header.subarray(0, archiveMagic.length).equals(archiveMagic) ||
        readSync(handle, tag, 0, tagSize, headerSize + payloadSize) !== tagSize
      )
        throw new Error("Recovery archive format is invalid");
    } finally {
      closeSync(handle);
    }

    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      header.subarray(archiveMagic.length),
      {
        authTagLength: tagSize,
      },
    );
    decipher.setAAD(Buffer.concat([header, Buffer.from(id, "ascii")]));
    decipher.setAuthTag(tag);
    await pipeline(
      createReadStream(archive, {
        start: headerSize,
        end: headerSize + payloadSize - 1,
      }),
      decipher,
      createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
    );
    validateSnapshot(temporary, registrarPublicKey, expectedStateSha384);
    fenceRecoveredWriter(temporary);
    return sha384;
  });
}
