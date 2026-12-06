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
  signStagingApproval,
} from "./fixtures/staging-fixture-sdk.js";

test("verified backup recovery preserves balances, replay protection and revocations", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = await testCustody(dir);
  try {
    const registrar = readFileSync(join(dir, "registrar.pub"));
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
    fx.enroll(fx.key("audit"), 2, true);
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

    const currentFile = join(dir, "current.sqlite");
    const currentDigest = await createStagingBackup(
      fx.file,
      currentFile,
      registrar,
    );
    assert.notEqual(staleDigest, currentDigest);
    assert.equal(statSync(currentFile).mode & 0o777, 0o600);
    const restoredFile = join(dir, "restored.sqlite");
    const tamperedFile = join(dir, "tampered.sqlite");
    copyFileSync(currentFile, tamperedFile);
    const tampered = readFileSync(tamperedFile);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    writeFileSync(tamperedFile, tampered);
    for (const backup of [staleFile, tamperedFile]) {
      await assert.rejects(
        restoreStagingBackup(backup, restoredFile, registrar, currentDigest),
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
      ),
      currentDigest,
    );
    await assert.rejects(
      restoreStagingBackup(currentFile, restoredFile, registrar, currentDigest),
      /destination .* already exists/,
    );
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
    assert.deepEqual(receive(currentEnvelope), receipt);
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
      ),
      activeDigest,
    );
    assert.equal(statSync(destination).mode & 0o777, 0o600);
    fx.restart(destination);
    assert.deepEqual(receive(), receipt);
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
          cliArchive,
        ]);
        return JSON.parse(stdout) as { sha384: string; keyId: string };
      };
      writeFileSync(
        config,
        JSON.stringify({
          database: destination,
          registrarPublicKeyFile: registrarFile,
          recoveryEncryption,
        }),
      );
      const approved = await runRecovery("backup-encrypted");
      assert.equal(approved.keyId, activeKey.id);
      const cliDatabase = join(dir, "cli-replacement.sqlite");
      writeFileSync(
        config,
        JSON.stringify({
          database: cliDatabase,
          registrarPublicKeyFile: registrarFile,
          recoveryEncryption,
          recoveryBackupSha384: approved.sha384,
        }),
      );
      assert.deepEqual(await runRecovery("restore-encrypted"), approved);
      fx.restart(cliDatabase);
      assert.deepEqual(receive(), receipt);
      assert.equal(fx.store.balance("eur-clearing"), 250);
      t.diagnostic(
        "packed backup-encrypted and restore-encrypted CLI preserved receipt and balance",
      );
    }
  } finally {
    fx.close();
  }
});
