import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CommitteeLedger,
  MlDsaSigner,
  paymentOrderBytes,
  type PaymentOrder,
} from "../modules/mpc/src/index";
test("the enrolled committee authorizes one durable posting of the signed payment", () => {
  const dsa = new MlDsaSigner();
  const keys = ["head", "risk", "compliance"].map((id) => ({
    id,
    ...dsa.generateKeyPair("ml-dsa-65"),
  }));
  const roster = keys.map((k) => ({
    id: k.id,
    publicKey: Buffer.from(k.publicKey).toString("base64"),
  }));
  const order: PaymentOrder = {
    source: "alice",
    beneficiary: "bob",
    cents: 30,
    nonce: "unique-nonce",
    expiresAt: 10,
    currency: "EUR",
    instructionHash: "af".repeat(32),
  };
  const approve = (o: PaymentOrder) =>
    keys.map((k) => ({
      officer: k.id,
      signature: Buffer.from(
        dsa.sign(paymentOrderBytes(o), k.secretKey, "ml-dsa-65").signature,
      ).toString("base64"),
    }));
  const approvals = approve(order);
  const dir = mkdtempSync(join(tmpdir(), "payment-approval-"));
  const file = join(dir, "ledger.db");
  try {
    const ledger = new CommitteeLedger(file, roster, () => 5);
    let receipt;
    try {
      ledger.openAccount("alice", 50);
      ledger.openAccount("bob", 0);
      assert.throws(
        () => ledger.settle(order, approvals.slice(1)),
        /Three approvals/,
      );
      assert.throws(
        () =>
          ledger.settle(order, [approvals[0]!, approvals[0]!, approvals[2]!]),
        /approval refused/,
      );
      for (const change of [
        { cents: 31 },
        { nonce: "other" },
        { beneficiary: "carol" },
        { expiresAt: 11 },
        { instructionHash: "ad".repeat(32) },
      ])
        assert.throws(
          () => ledger.settle({ ...order, ...change }, approvals),
          /approval refused/,
        );
      const expired = { ...order, expiresAt: 5 };
      assert.throws(() => ledger.settle(expired, approve(expired)), /Expired/);
      assert.equal(ledger.balance("alice"), 50);
      assert.equal(ledger.balance("bob"), 0);
      receipt = ledger.settle(order, approvals);
    } finally {
      ledger.close();
    }
    const reopened = new CommitteeLedger(file, roster, () => 20);
    try {
      assert.equal(reopened.settle(order, approvals), receipt);
      const conflict = { ...order, cents: 31 };
      assert.throws(
        () => reopened.settle(conflict, approve(conflict)),
        /Nonce/,
      );
      assert.equal(reopened.balance("alice"), 20);
      assert.equal(reopened.balance("bob"), 30);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
