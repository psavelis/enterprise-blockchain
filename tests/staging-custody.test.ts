import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import {
  signStagingApproval,
  verifyStagingReceipt,
  createStagingEnvelope,
  receiveStagingEnvelope,
  ManagedBankProvider,
} from "./fixtures/staging-fixture-sdk.js";
import type { StagingApproval } from "./fixtures/staging-fixture-sdk.js";
const run = promisify(execFile);
test("managed staging binds approval, custody, roster and exactly-once credit across processes and restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pay-"));
  const fx = await testCustody(dir);
  try {
    const { instruction, provider } = fx;
    assert.throws(
      () =>
        fx.store.openAccount(
          { id: "fraudulent", owner: "sender", cents: 500 },
          "",
        ),
      /Untrusted/,
    );
    const sender = provider("sender"),
      receiver = provider("receiver");
    const worker = async (
      subject: string,
      role: string,
      input: string,
    ): Promise<unknown> => {
      const { stdout } = await run(process.execPath, [
        "--import",
        "tsx",
        fileURLToPath(new URL("./fixtures/staging-worker.ts", import.meta.url)),
        dir,
        subject,
        role,
        input,
        ...(role === "receive" ? [fx.writerFence] : []),
      ]);
      return JSON.parse(stdout) as unknown;
    };
    const requestFile = join(dir, "instruction.json");
    writeFileSync(requestFile, JSON.stringify(instruction));
    const approvals = (await Promise.all(
      fx.officers.map((s) => worker(s, "approve", requestFile)),
    )) as StagingApproval[];
    const envelope = createStagingEnvelope(fx.store, sender, {
      instruction,
      approvals,
    });
    const receive = (wire: unknown) =>
      receiveStagingEnvelope(fx.store, receiver, "sender", wire);
    const fake = new ManagedBankProvider(
      "receiver",
      join(dir, "unavailable.sock"),
      () => fx.store.directory(),
      fx.custodyTrust("receiver"),
    );
    assert.throws(
      () => receiveStagingEnvelope(fx.store, fake, "sender", envelope),
      /custody unavailable/,
    );
    const misbound = new ManagedBankProvider(
      "risk",
      join(dir, "audit.sock"),
      () => fx.store.directory(),
      fx.custodyTrust("risk"),
    );
    assert.throws(
      () => signStagingApproval(fx.store, misbound, instruction),
      /custody unavailable/,
    );
    const wrong = createStagingEnvelope(fx.store, sender, {
      instruction: { ...instruction, beneficiary: "other-clearing" },
      approvals,
    });
    assert.throws(() => receive(wrong), /approval refused/);
    assert.throws(
      () =>
        receive(
          createStagingEnvelope(fx.store, sender, {
            instruction,
            approvals: [approvals[0]!, approvals[0]!, approvals[2]!],
          }),
        ),
      /approval refused/,
    );
    fx.rotate(["risk", "payments", "replacement"], 2);
    assert.throws(() => receive(envelope), /approval refused/);
    assert.throws(
      () => signStagingApproval(fx.store, provider("audit"), instruction),
      /outside enrolled/,
    );
    assert.throws(() => fx.rotate(fx.officers, 2), /Stale approval policy/);
    assert.equal(fx.store.balance("eur-clearing"), 0);
    assert.equal(fx.store.balance("other-clearing"), 0);
    const members = ["risk", "payments", "replacement"];
    const fresh = members.map((s) =>
      signStagingApproval(fx.store, provider(s), instruction),
    );
    const next = createStagingEnvelope(fx.store, sender, {
      instruction,
      approvals: fresh,
    });
    const wire = join(dir, "envelope.json");
    writeFileSync(wire, JSON.stringify(next));
    const receipts = await Promise.all([
      worker("receiver", "receive", wire),
      worker("receiver", "receive", wire),
    ]);
    const directory = fx.store.directory();
    const receipt = verifyStagingReceipt(directory, instruction, receipts[0]);
    assert.match(receipt, /^[a-f0-9]{96}$/);
    assert.equal(
      verifyStagingReceipt(directory, instruction, receipts[1]),
      receipt,
    );
    fx.restart();
    assert.equal(
      verifyStagingReceipt(directory, instruction, receive(next)),
      receipt,
    );
    assert.equal(fx.store.policy().revision, 2);
    assert.equal(fx.store.balance("eur-clearing"), 250);
    assert.equal(fx.store.balance("sender"), 99750);
    const other = { ...instruction, cents: 300 };
    const conflict = createStagingEnvelope(fx.store, sender, {
      instruction: other,
      approvals: members.map((s) =>
        signStagingApproval(fx.store, provider(s), other),
      ),
    });
    assert.throws(() => receive(conflict), /Nonce already used/);
    assert.equal("settle" in fx.store, false);
    assert.throws(
      () => fx.enroll(fx.key("receiver", 1), 2, true),
      /current custody handle/,
    );
    fx.enroll(fx.key("sender", 1), 2);
    assert.throws(
      () => fx.enroll(fx.key("sender"), 3, true),
      /current custody handle/,
    );
    fx.restart();
    assert.throws(() => receive(next), /unavailable/);
    const afterRotation = createStagingEnvelope(fx.store, sender, {
      instruction,
      approvals: fresh,
    });
    fx.enroll(fx.key("receiver"), 2, true);
    fx.restart();
    assert.throws(() => receive(afterRotation), /unavailable/);
    assert.throws(
      () => fx.enroll(fx.key("receiver"), 3),
      /reused custody handle/,
    );
    assert.equal(fx.store.balance("eur-clearing"), 250);
    assert.equal(fx.store.balance("other-clearing"), 0);
    fx.open({ id: "sender", owner: "sender", cents: 100000 });
    assert.equal(fx.store.balance("sender"), 99750);
    assert.throws(
      () => fx.open({ id: "sender", owner: "sender", cents: 1234 }),
      /Conflicting/,
    );
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
