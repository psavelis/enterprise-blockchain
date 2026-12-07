import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createHash,
  createSecretKey,
  generateKeySync,
  randomBytes,
} from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import {
  createStagingBackup,
  createEncryptedStagingBackup,
  createStagingEnvelope,
  receiveStagingEnvelope,
  restoreStagingBackup,
  restoreEncryptedStagingBackup,
  readStagingRecoveryStateSha384,
  signStagingApproval,
  StagingStore,
} from "./fixtures/staging-fixture-sdk.js";

test("verified backup recovery preserves balances, replay protection and revocations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = await testCustody(dir);
  try {
    const registrar = readFileSync(join(dir, "registrar.pub"));
    const staleState = readStagingRecoveryStateSha384(fx.file, registrar);
    const original = fx.instruction;
    const earlier = { ...original, nonce: "earlier-unspent-order" };
    const staleEnvelope = createStagingEnvelope(
      fx.store,
      fx.provider("sender"),
      {
        instruction: earlier,
        approvals: fx.officers.map((subject) =>
          signStagingApproval(fx.store, fx.provider(subject), earlier),
        ),
      },
    );
    const staleFile = join(dir, "stale.sqlite");
    const staleDigest = await createStagingBackup(
      fx.file,
      staleFile,
      registrar,
    );

    const members = ["risk", "payments", "replacement"];
    fx.rotate(members, 2);
    const rotatedState = readStagingRecoveryStateSha384(fx.file, registrar);
    assert.notEqual(rotatedState, staleState);
    fx.enroll(fx.key("audit"), 2, true);
    const revokedState = readStagingRecoveryStateSha384(fx.file, registrar);
    assert.notEqual(revokedState, rotatedState);
    const currentEnvelope = createStagingEnvelope(
      fx.store,
      fx.provider("sender"),
      {
        instruction: original,
        approvals: members.map((subject) =>
          signStagingApproval(fx.store, fx.provider(subject), original),
        ),
      },
    );
    const receive = (wire: unknown) =>
      receiveStagingEnvelope(fx.store, fx.provider("receiver"), "sender", wire);
    const receipt = receive(currentEnvelope);
    const currentState = readStagingRecoveryStateSha384(fx.file, registrar);
    assert.notEqual(currentState, revokedState);

    const currentFile = join(dir, "current.sqlite");
    const currentDigest = await createStagingBackup(
      fx.file,
      currentFile,
      registrar,
    );
    assert.notEqual(staleDigest, currentDigest);
    await assert.rejects(
      () =>
        restoreStagingBackup(
          staleFile,
          join(dir, "rolled-back.sqlite"),
          registrar,
          staleDigest,
          currentState,
        ),
      /independently approved settlement state/,
    );
    assert.equal(existsSync(join(dir, "rolled-back.sqlite")), false);
    assert.equal(
      readStagingRecoveryStateSha384(currentFile, registrar),
      currentState,
    );
    assert.equal(statSync(currentFile).mode & 0o777, 0o600);
    const restoredFile = join(dir, "restored.sqlite");
    const changedState = join(dir, "changed-balance.sqlite");
    copyFileSync(currentFile, changedState);
    const changed = new DatabaseSync(changedState);
    try {
      changed
        .prepare("UPDATE st_account SET cents=cents+1 WHERE id=?")
        .run("eur-clearing");
    } finally {
      changed.close();
    }
    const changedDigest = createHash("sha384")
      .update(readFileSync(changedState))
      .digest("hex");
    await assert.rejects(
      restoreStagingBackup(
        changedState,
        restoredFile,
        registrar,
        changedDigest,
        currentState,
      ),
      /independently approved settlement state/,
    );
    assert.equal(existsSync(restoredFile), false);
    const tamperedFile = join(dir, "tampered.sqlite");
    copyFileSync(currentFile, tamperedFile);
    const tampered = readFileSync(tamperedFile);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    writeFileSync(tamperedFile, tampered);
    for (const backup of [staleFile, tamperedFile]) {
      await assert.rejects(
        restoreStagingBackup(
          backup,
          restoredFile,
          registrar,
          currentDigest,
          currentState,
        ),
        /independently approved digest/,
      );
      assert.equal(existsSync(restoredFile), false);
    }
    await assert.rejects(
      restoreStagingBackup(
        currentFile,
        restoredFile,
        Buffer.alloc(registrar.length),
        currentDigest,
        currentState,
      ),
      /trust anchor mismatch/,
    );
    assert.equal(existsSync(restoredFile), false);

    assert.equal(
      await restoreStagingBackup(
        currentFile,
        restoredFile,
        registrar,
        currentDigest,
        currentState,
      ),
      currentDigest,
    );
    await assert.rejects(
      restoreStagingBackup(
        currentFile,
        restoredFile,
        registrar,
        currentDigest,
        currentState,
      ),
      /destination .* already exists/,
    );
    assert.equal(
      readStagingRecoveryStateSha384(restoredFile, registrar),
      currentState,
    );
    const olderSource = join(dir, "pre-fence.sqlite");
    copyFileSync(currentFile, olderSource);
    const olderSchema = new DatabaseSync(olderSource);
    try {
      olderSchema.exec("DROP TABLE st_receiver_fence");
    } finally {
      olderSchema.close();
    }
    const olderDigest = createHash("sha384")
      .update(readFileSync(olderSource))
      .digest("hex");
    const olderDestination = join(dir, "pre-fence-restored.sqlite");
    await restoreStagingBackup(
      olderSource,
      olderDestination,
      registrar,
      olderDigest,
      currentState,
    );
    const migrated = new StagingStore(olderDestination, registrar);
    try {
      assert.throws(
        () => migrated.attachReceiver(fx.writerFence),
        /Receiver writer was superseded/,
      );
      migrated.activateReceiver({ generation: 2, stateSha384: currentState });
      assert.equal(migrated.balance("eur-clearing"), 250);
    } finally {
      migrated.close();
    }
    const restored = new StagingStore(restoredFile, registrar);
    try {
      assert.throws(
        () => restored.attachReceiver(fx.writerFence),
        /Receiver writer was superseded/,
      );
      assert.throws(
        () =>
          restored.activateReceiver({
            generation: 1,
            stateSha384: currentState,
          }),
        /generation must advance/,
      );
    } finally {
      restored.close();
    }
    // Stop using the original writer before opening the restored database.
    fx.restart(restoredFile);
    assert.equal(fx.store.policy().revision, 2);
    assert.throws(
      () =>
        fx.store
          .directory()
          .resolve("audit", "officer-approval", fx.key("audit").handle),
      /unavailable/,
    );
    assert.throws(() => receive(staleEnvelope), /approval refused/);
    assert.equal(receive(currentEnvelope).receipt, receipt.receipt);
    assert.equal(fx.store.balance("sender"), 99750);
    assert.equal(fx.store.balance("eur-clearing"), 250);
    assert.equal(fx.store.balance("other-clearing"), 0);
  } finally {
    fx.close();
  }
});

test("encrypted backups authenticate the approved archive and its key version across rotation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-encrypted-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = await testCustody(dir);
  try {
    const registrarFile = join(dir, "registrar.pub");
    const registrar = readFileSync(registrarFile);
    const oldKey = {
      id: "backup-previous",
      key: generateKeySync("aes", { length: 256 }),
    };
    const activeBytes = randomBytes(32);
    const keyFile = join(dir, "backup.key");
    writeFileSync(keyFile, activeBytes, { mode: 0o600 });
    const activeKey = {
      id: "backup-active",
      key: createSecretKey(activeBytes),
    };
    activeBytes.fill(0);

    const oldState = readStagingRecoveryStateSha384(fx.file, registrar);
    const oldArchive = join(dir, "previous.archive");
    const oldDigest = await createEncryptedStagingBackup(
      fx.file,
      oldArchive,
      registrar,
      oldKey,
    );
    const instruction = {
      ...fx.instruction,
      nonce: "protected-order-reference",
    };
    const envelope = createStagingEnvelope(fx.store, fx.provider("sender"), {
      instruction,
      approvals: fx.officers.map((subject) =>
        signStagingApproval(fx.store, fx.provider(subject), instruction),
      ),
    });
    const receive = () =>
      receiveStagingEnvelope(
        fx.store,
        fx.provider("receiver"),
        "sender",
        envelope,
      );
    const receipt = receive();
    const currentState = readStagingRecoveryStateSha384(fx.file, registrar);
    assert.notEqual(currentState, oldState);

    const activeArchive = join(dir, "active.archive");
    const activeDigest = await createEncryptedStagingBackup(
      fx.file,
      activeArchive,
      registrar,
      activeKey,
    );
    assert.equal(statSync(activeArchive).mode & 0o777, 0o600);
    const bytes = readFileSync(activeArchive);
    assert.equal(bytes.includes(Buffer.from("SQLite format 3")), false);
    assert.equal(bytes.includes(Buffer.from(instruction.nonce)), false);
    const repeatedArchive = join(dir, "repeat.archive");
    assert.notEqual(
      await createEncryptedStagingBackup(
        fx.file,
        repeatedArchive,
        registrar,
        activeKey,
      ),
      activeDigest,
    );
    const corruptedArchive = join(dir, "corrupted.archive");
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    writeFileSync(corruptedArchive, bytes);
    const corruptedDigest = createHash("sha384").update(bytes).digest("hex");
    const plaintext = join(dir, "legacy.sqlite");
    const plainDigest = await createStagingBackup(
      fx.file,
      plaintext,
      registrar,
    );

    const destination = join(dir, "replacement.sqlite");
    await assert.rejects(
      restoreEncryptedStagingBackup(
        oldArchive,
        destination,
        registrar,
        oldDigest,
        oldKey,
        currentState,
      ),
      /independently approved settlement state/,
    );
    assert.equal(existsSync(destination), false);
    for (const [archive, digest] of [
      [oldArchive, activeDigest],
      [corruptedArchive, activeDigest],
    ]) {
      await assert.rejects(
        restoreEncryptedStagingBackup(
          archive!,
          destination,
          registrar,
          digest!,
          activeKey,
          currentState,
        ),
        /independently approved digest/,
      );
    }
    await assert.rejects(
      restoreEncryptedStagingBackup(
        plaintext,
        destination,
        registrar,
        plainDigest,
        activeKey,
        currentState,
      ),
      /archive format is invalid/,
    );
    for (const key of [
      { id: activeKey.id, key: oldKey.key },
      { id: oldKey.id, key: activeKey.key },
    ]) {
      await assert.rejects(
        restoreEncryptedStagingBackup(
          activeArchive,
          destination,
          registrar,
          activeDigest,
          key,
          currentState,
        ),
        /authenticate/,
      );
    }
    await assert.rejects(
      restoreEncryptedStagingBackup(
        corruptedArchive,
        destination,
        registrar,
        corruptedDigest,
        activeKey,
        currentState,
      ),
      /authenticate/,
    );
    await assert.rejects(
      restoreEncryptedStagingBackup(
        activeArchive,
        destination,
        Buffer.alloc(registrar.length),
        activeDigest,
        activeKey,
        currentState,
      ),
      /trust anchor mismatch/,
    );
    assert.equal(existsSync(destination), false);
    assert.equal(
      readdirSync(dir).some((name) => name.startsWith(".payment-recovery-")),
      false,
    );

    // The previous key remains usable for an explicitly approved historical archive.
    assert.equal(
      await restoreEncryptedStagingBackup(
        oldArchive,
        join(dir, "historical.sqlite"),
        registrar,
        oldDigest,
        oldKey,
        oldState,
      ),
      oldDigest,
    );
    assert.equal(
      await restoreEncryptedStagingBackup(
        activeArchive,
        destination,
        registrar,
        activeDigest,
        activeKey,
        currentState,
      ),
      activeDigest,
    );
    assert.equal(statSync(destination).mode & 0o777, 0o600);
    const restored = new StagingStore(destination, registrar);
    try {
      assert.throws(
        () => restored.attachReceiver(fx.writerFence),
        /Receiver writer was superseded/,
      );
    } finally {
      restored.close();
    }
    fx.restart(destination);
    assert.equal(receive().receipt, receipt.receipt);
    assert.equal(fx.store.balance("sender"), 99750);
    assert.equal(fx.store.balance("eur-clearing"), 250);

    const cli = process.env.PAYMENT_TEST_ENTRY;
    if (cli) {
      const run = promisify(execFile);
      const config = join(dir, "cli.json");
      const cliArchive = join(dir, "cli.archive");
      const recoveryEncryption = { keyId: activeKey.id, keyFile };
      const runRecovery = async (role: string) => {
        const { stdout } = await run(process.execPath, [
          cli,
          "--profile=cnsa-2.0",
          "--staging",
          role,
          config,
          ...(role === "recovery-checkpoint" ? [] : [cliArchive]),
        ]);
        return JSON.parse(stdout) as {
          sha384?: string;
          keyId?: string;
          stateSha384?: string;
        };
      };
      writeFileSync(
        config,
        JSON.stringify({
          database: destination,
          registrarPublicKeyFile: registrarFile,
          recoveryEncryption,
        }),
      );
      const checkpoint = await runRecovery("recovery-checkpoint");
      assert.equal(checkpoint.stateSha384, currentState);
      const approved = await runRecovery("backup-encrypted");
      assert.equal(approved.keyId, activeKey.id);
      const cliDatabase = join(dir, "cli-replacement.sqlite");
      const replacement = {
        database: cliDatabase,
        registrarPublicKeyFile: registrarFile,
        recoveryEncryption,
        recoveryBackupSha384: approved.sha384,
      };
      writeFileSync(config, JSON.stringify(replacement));
      await assert.rejects(
        runRecovery("restore-encrypted"),
        /approved settlement state SHA-384/,
      );
      writeFileSync(
        config,
        JSON.stringify({ ...replacement, recoveryStateSha384: oldState }),
      );
      await assert.rejects(
        runRecovery("restore-encrypted"),
        /differs from the independently approved settlement state/,
      );
      assert.equal(existsSync(cliDatabase), false);
      writeFileSync(
        config,
        JSON.stringify({
          ...replacement,
          recoveryStateSha384: checkpoint.stateSha384,
        }),
      );
      assert.deepEqual(await runRecovery("restore-encrypted"), approved);
      assert.deepEqual(await runRecovery("recovery-checkpoint"), checkpoint);
      fx.restart(cliDatabase);
      assert.equal(receive().receipt, receipt.receipt);
      assert.equal(fx.store.balance("eur-clearing"), 250);
      t.diagnostic(
        "packed backup-encrypted and restore-encrypted CLI preserved receipt and balance",
      );
    }
  } finally {
    fx.close();
  }
});
