import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import {
  createStagingBackup,
  createStagingEnvelope,
  receiveStagingEnvelope,
  restoreStagingBackup,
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
