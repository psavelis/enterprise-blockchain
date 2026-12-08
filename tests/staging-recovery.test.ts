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
  BankKeyDirectory,
  MlDsaSigner,
  encodeBankKeyRecord,
  type BankKeyRecord,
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

test("strict bank key retirement survives authenticated journal recovery", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-key-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dsa = new MlDsaSigner();
  const root = dsa.generateKeyPair("ml-dsa-87");
  const registrar = Buffer.from(root.publicKey);
  const sign = (record: BankKeyRecord) =>
    Buffer.from(
      dsa.sign(encodeBankKeyRecord(record), root.secretKey, "ml-dsa-87")
        .signature,
    );
  const before: BankKeyRecord = {
    subject: "fixture-bank",
    purpose: "instruction-signing",
    handle: "fixture-original",
    algorithm: "ML-DSA-87",
    publicKey: Buffer.from(dsa.generateKeyPair("ml-dsa-87").publicKey).toString(
      "base64",
    ),
    x25519Spki: "",
    revision: 1,
    validFrom: 0,
    validUntil: 20,
    revoked: false,
  };
  const revoked = { ...before, revision: 2, revoked: true };
  const relabeled = { ...before, revision: 3, handle: "fixture-relabeled" };
  const replacement = {
    ...relabeled,
    handle: "fixture-replacement",
    publicKey: Buffer.from(dsa.generateKeyPair("ml-dsa-87").publicKey).toString(
      "base64",
    ),
  };

  const sender = new BankKeyDirectory(registrar, () => 10, "cnsa-2.0");
  sender.publish(before, sign(before));
  sender.publish(revoked, sign(revoked));
  assert.throws(
    () => sender.publish(relabeled, sign(relabeled)),
    /reused custody public key/,
  );
  assert.throws(
    () => sender.resolve(before.subject, before.purpose),
    /unavailable/,
  );
  sender.publish(replacement, sign(replacement));
  assert.equal(
    sender.resolve(before.subject, before.purpose).handle,
    replacement.handle,
  );

  const database = join(dir, "bank-history.sqlite");
  const store = new StagingStore(database, registrar, () => 10);
  try {
    store.enroll(before, sign(before).toString("base64"));
    store.enroll(revoked, sign(revoked).toString("base64"));
    assert.throws(
      () => store.enroll(relabeled, sign(relabeled).toString("base64")),
      /reused custody public key/,
    );
    const reusedHandle = { ...replacement, handle: before.handle };
    assert.throws(
      () => store.enroll(reusedHandle, sign(reusedHandle).toString("base64")),
      /reused custody handle/,
    );
    store.enroll(replacement, sign(replacement).toString("base64"));
    const reusedRoleKey: BankKeyRecord = {
      ...replacement,
      purpose: "settlement-receipt",
      revision: 1,
      handle: "fixture-other-purpose",
    };
    assert.throws(
      () => store.enroll(reusedRoleKey, sign(reusedRoleKey).toString("base64")),
      /reused custody public key/,
    );
  } finally {
    store.close();
  }

  // A signed row from the old journal format can describe previously reused material.
  const historical = { ...relabeled, revision: 4 };
  const legacyDb = new DatabaseSync(database);
  try {
    legacyDb
      .prepare(
        "INSERT INTO st_bank(subject,purpose,revision,handle,record,signature) VALUES(?,?,?,?,?,?)",
      )
      .run(
        historical.subject,
        historical.purpose,
        historical.revision,
        historical.handle,
        JSON.stringify(historical),
        sign(historical).toString("base64"),
      );
  } finally {
    legacyDb.close();
  }
  const checkpoint = readStagingRecoveryStateSha384(database, registrar);
  const backup = join(dir, "approved.sqlite");
  const digest = await createStagingBackup(database, backup, registrar);
  const restored = join(dir, "restored.sqlite");
  await restoreStagingBackup(backup, restored, registrar, digest, checkpoint);
  assert.equal(readStagingRecoveryStateSha384(restored, registrar), checkpoint);

  const recovered = new StagingStore(restored, registrar, () => 10);
  try {
    const resolve = () =>
      recovered.directory().resolve(before.subject, before.purpose);
    assert.throws(resolve, /unavailable/);
    const retiredInRestore = {
      ...replacement,
      revision: 5,
      handle: "fixture-used-material",
    };
    assert.throws(
      () =>
        recovered.enroll(
          retiredInRestore,
          sign(retiredInRestore).toString("base64"),
        ),
      /reused custody public key/,
    );
    const fresh = {
      ...retiredInRestore,
      handle: "fixture-fresh",
      publicKey: Buffer.from(
        dsa.generateKeyPair("ml-dsa-87").publicKey,
      ).toString("base64"),
    };
    recovered.enroll(fresh, sign(fresh).toString("base64"));
    assert.equal(resolve().handle, fresh.handle);
    t.diagnostic(
      "Signed bank-key history preserved without reactivating retired credential material",
    );
  } finally {
    recovered.close();
  }
});

test("officer attestation retirement survives signed roster restore", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-attestation-history-"));
  const fx = await testCustody(dir);
  try {
    const previousRisk = fx.officerCustody("risk");
    await fx.rotateAttestation("risk");
    const quorum = ["risk", "payments", "replacement"];
    fx.rotate(quorum, 2);
    const retired = /Retired or reassigned officer attestation key/;
    assert.throws(
      () =>
        fx.rotate(quorum, 3, (subject) =>
          subject === "risk" ? previousRisk : fx.officerCustody(subject),
        ),
      retired,
    );
    assert.throws(() => fx.rotate(fx.officers, 3), retired);
    assert.throws(
      () =>
        fx.rotate(fx.officers, 3, (subject) =>
          fx.officerCustody(subject === "audit" ? "replacement" : subject),
        ),
      retired,
    );
    assert.equal(fx.store.policy().revision, 2);

    // Preserve a registrar-signed entry that an earlier SDK could store.
    const current = fx.store.policy();
    const historical = {
      revision: 3,
      officers: current.officers.map((member) =>
        member.subject === "risk"
          ? { ...member, custody: previousRisk }
          : member,
      ),
    };
    const legacyDb = new DatabaseSync(fx.file);
    try {
      legacyDb
        .prepare("INSERT INTO st_policy VALUES(?,?,?)")
        .run(
          historical.revision,
          JSON.stringify(historical),
          fx.signPolicy(historical),
        );
    } finally {
      legacyDb.close();
    }
    const registrar = readFileSync(join(dir, "registrar.pub"));
    const checkpoint = readStagingRecoveryStateSha384(fx.file, registrar);
    const backup = join(dir, "approved-roster.sqlite");
    const digest = await createStagingBackup(fx.file, backup, registrar);
    const restored = join(dir, "restored-roster.sqlite");
    await restoreStagingBackup(backup, restored, registrar, digest, checkpoint);
    assert.equal(
      readStagingRecoveryStateSha384(restored, registrar),
      checkpoint,
    );

    fx.restart(restored);
    const instruction = fx.instruction;
    const approve = (subject: string) =>
      signStagingApproval(fx.store, fx.provider(subject), instruction);
    assert.throws(approve.bind(null, "risk"), retired);
    assert.throws(() => fx.rotate(quorum, 4), retired);
    assert.equal(fx.store.balance(instruction.beneficiary), 0);

    await fx.rotateAttestation("risk");
    fx.rotate(quorum, 4);
    const envelope = createStagingEnvelope(fx.store, fx.provider("sender"), {
      instruction,
      approvals: quorum.map(approve),
    });
    const receive = () =>
      receiveStagingEnvelope(
        fx.store,
        fx.provider("receiver"),
        "sender",
        envelope,
      );
    const receipt = receive();
    assert.equal(receive().receipt, receipt.receipt);
    assert.equal(fx.store.balance(instruction.beneficiary), instruction.cents);
    t.diagnostic(
      "Retired officer attestation keys stayed unavailable after roster restore",
    );
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore and receiver admission authenticate and reconcile the recovery journals", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-recovery-journals-"));
  const fx = await testCustody(dir);
  try {
    const registrar = readFileSync(join(dir, "registrar.pub"));
    const original = join(dir, "original.sqlite");
    const post = (nonce: string, members: string[]) => {
      const instruction = { ...fx.instruction, nonce };
      const wire = createStagingEnvelope(fx.store, fx.provider("sender"), {
        instruction,
        approvals: members.map((officer) =>
          signStagingApproval(fx.store, fx.provider(officer), instruction),
        ),
      });
      receiveStagingEnvelope(fx.store, fx.provider("receiver"), "sender", wire);
    };
    post("z-first-posting", fx.officers);
    post("a-second-posting", fx.officers);
    await fx.rotateAttestation("risk");
    fx.enroll(fx.key("audit"), 2, true);
    const replacement = ["risk", "payments", "replacement"];
    fx.rotate(replacement, 2);
    post("m-after-rotation", replacement);
    assert.equal(
      fx.store.balance(fx.instruction.beneficiary),
      3 * fx.instruction.cents,
    );
    const originalDigest = await createStagingBackup(
      fx.file,
      original,
      registrar,
    );
    const originalState = readStagingRecoveryStateSha384(fx.file, registrar);
    const restored = join(dir, "reconstructed.sqlite");
    await restoreStagingBackup(
      original,
      restored,
      registrar,
      originalDigest,
      originalState,
    );
    const recovered = new StagingStore(restored, registrar);
    try {
      recovered.activateReceiver({
        generation: 100,
        stateSha384: originalState,
      });
      assert.equal(
        recovered.balance(fx.instruction.beneficiary),
        3 * fx.instruction.cents,
      );
    } finally {
      recovered.close();
    }
    const cases = [
      {
        name: "bank-signature",
        change: "UPDATE st_bank SET signature='' WHERE id=1",
        error: /Untrusted key record/,
      },
      {
        name: "bank-handle",
        change: "UPDATE st_bank SET handle='different-local-handle' WHERE id=1",
        error: /Bank journal metadata differs from its signed enrollment/,
      },
      {
        name: "roster-signature",
        change: "UPDATE st_policy SET signature='' WHERE revision=1",
        error: /Untrusted approval policy/,
      },
      {
        name: "opening-signature",
        change: "UPDATE st_account SET signature='' WHERE id='sender'",
        error: /Untrusted account opening/,
      },
      {
        name: "account-owner",
        change:
          "UPDATE st_account SET owner='different-owner' WHERE id='sender'",
        error: /Account journal metadata differs from its signed opening/,
      },
      {
        name: "balance",
        change: "UPDATE st_account SET cents=cents+1 WHERE id='eur-clearing'",
        error:
          /Recovery balance differs from signed openings and recorded postings/,
      },
      {
        name: "missing-posting",
        change: "DELETE FROM st_posting WHERE nonce='z-first-posting'",
        error:
          /Recovery balance differs from signed openings and recorded postings/,
      },
      {
        name: "receipt",
        change:
          "UPDATE st_posting SET receipt='' WHERE nonce='a-second-posting'",
        error: /Recovery posting differs from its canonical order or receipt/,
      },
      {
        name: "nonce",
        change:
          "UPDATE st_posting SET nonce='different-posting' WHERE nonce='z-first-posting'",
        error: /Recovery posting differs from its canonical order or receipt/,
      },
      {
        name: "order-encoding",
        change:
          "UPDATE st_posting SET order_bytes=order_bytes || ' ' WHERE nonce='z-first-posting'",
        error: /Recovery posting differs from its canonical order or receipt/,
      },
      {
        name: "unknown-roster",
        change:
          "UPDATE st_posting SET policy_revision=99 WHERE nonce='a-second-posting'",
        error: /Recovery posting references an unknown approval policy/,
      },
      {
        name: "missing-approvals",
        change:
          "UPDATE st_posting SET approvals='[]' WHERE nonce='z-first-posting'",
        error: /Recovery posting requires three independent approvals/,
      },
      {
        name: "duplicate-approval",
        change: `UPDATE st_posting SET approvals=json_set(approvals,'$[1]',json_extract(approvals,'$[0]')) WHERE nonce='z-first-posting'`,
        error: /Recovery officer approval refused/,
      },
      {
        name: "approval-signature",
        change: `UPDATE st_posting SET approvals=json_set(approvals,'$[0].signature','') WHERE nonce='z-first-posting'`,
        error: /Recovery officer approval refused/,
      },
      {
        name: "custody-receipt",
        change: `UPDATE st_posting SET approvals=json_remove(approvals,'$[0].custodyReceipt') WHERE nonce='z-first-posting'`,
        error: /Recovery officer approval refused/,
      },
      {
        name: "wrong-order-approval",
        change: `UPDATE st_posting SET approvals=(SELECT approvals FROM st_posting WHERE nonce='a-second-posting') WHERE nonce='z-first-posting'`,
        error: /Recovery officer approval refused/,
      },
      {
        name: "wrong-policy-approval",
        change:
          "UPDATE st_posting SET policy_revision=2 WHERE nonce='z-first-posting'",
        error: /Recovery officer approval refused/,
      },
    ];
    const key = {
      id: "synthetic-recovery-key",
      key: generateKeySync("aes", { length: 256 }),
    };
    const writerFence = (file: string) => {
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        return reader
          .prepare(
            "SELECT generation,fence_sha384 FROM st_receiver_fence WHERE id=1",
          )
          .get();
      } finally {
        reader.close();
      }
    };
    for (const { name, change, error } of cases) {
      const database = join(dir, name + ".sqlite");
      copyFileSync(original, database);
      const damaged = new DatabaseSync(database);
      try {
        damaged.exec(change);
      } finally {
        damaged.close();
      }
      // Approve the exact fixture bytes and state to exercise journal checks independently.
      const approved = readStagingRecoveryStateSha384(database, registrar);
      const digest = createHash("sha384")
        .update(readFileSync(database))
        .digest("hex");
      const destination = join(dir, name + "-restored.sqlite");
      await assert.rejects(
        restoreStagingBackup(
          database,
          destination,
          registrar,
          digest,
          approved,
        ),
        error,
      );
      assert.equal(existsSync(destination), false);

      const previousFence = writerFence(database);
      const store = new StagingStore(database, registrar);
      try {
        assert.throws(
          () =>
            store.activateReceiver({ generation: 100, stateSha384: approved }),
          error,
        );
        assert.equal(
          readStagingRecoveryStateSha384(database, registrar),
          approved,
        );
      } finally {
        store.close();
      }
      assert.deepEqual(writerFence(database), previousFence);
      if (["roster-signature", "balance", "custody-receipt"].includes(name)) {
        const encrypted = join(dir, name + ".archive");
        const encryptedDigest = await createEncryptedStagingBackup(
          database,
          encrypted,
          registrar,
          key,
        );
        await assert.rejects(
          restoreEncryptedStagingBackup(
            encrypted,
            destination,
            registrar,
            encryptedDigest,
            key,
            approved,
          ),
          error,
        );
        assert.equal(existsSync(destination), false);
      }
    }
    assert.equal(
      readdirSync(dir).some((entry) => entry.startsWith(".payment-recovery-")),
      false,
    );
    t.diagnostic(
      "Historical officer approvals and reconciled balances verified before restore and writer admission",
    );
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
