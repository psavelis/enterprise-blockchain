import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { paymentSigningKeySize } from "./payment-profile.js";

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

/** Take a consistent SQLite snapshot. Record the returned digest in the independently protected recovery log. */
export function createStagingBackup(
  database: string,
  destination: string,
  registrarPublicKey: Uint8Array,
): Promise<string> {
  if (!isAbsolute(database))
    throw new Error("Recovery source must be an absolute path");
  return publishSnapshot(destination, async (temporary) => {
    const source = new DatabaseSync(database, { readOnly: true });
    try {
      source.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
      verifyRegistrar(source, registrarPublicKey);
      source.prepare("VACUUM INTO ?").run(temporary);
    } finally {
      source.close();
    }
    return digest(temporary);
  });
}

/** Restore only the exact snapshot pinned by the operator's independently authenticated recovery record. */
export function restoreStagingBackup(
  backup: string,
  destination: string,
  registrarPublicKey: Uint8Array,
  expectedSha384: string,
): Promise<string> {
  if (!isAbsolute(backup))
    throw new Error("Recovery source must be an absolute path");
  if (!/^[a-f0-9]{96}$/.test(expectedSha384))
    throw new Error(
      "Recovery requires the independently approved SHA-384 digest",
    );
  return publishSnapshot(destination, async (temporary) => {
    copyFileSync(backup, temporary);
    const sha384 = await digest(temporary);
    if (sha384 !== expectedSha384)
      throw new Error(
        "Recovery snapshot differs from the independently approved digest",
      );
    const restored = new DatabaseSync(temporary, { readOnly: true });
    try {
      verifyRegistrar(restored, registrarPublicKey);
      if (restored.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw new Error(
          "Recovery snapshot failed SQLite consistency validation",
        );
    } finally {
      restored.close();
    }
    return sha384;
  });
}
