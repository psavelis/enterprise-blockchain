import assert from "node:assert/strict";
import test from "node:test";
import type { TransactionPayload } from "../modules/stark-settlement/src/index";

const sdkName = "@psavelis/enterprise-blockchain/stark-settlement";
const { createTestContext, LedgerService, StarknetProofAdapter } =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(
        sdkName
      )) as typeof import("../modules/stark-settlement/src/index.js"))
    : await import("../modules/stark-settlement/src/index.js");

test("the SDK root loads without optional settlement peers", async (t) => {
  if (process.env.PAYMENT_PACKED_SDK !== "1") {
    t.skip("Requires a clean installed SDK");
    return;
  }
  const rootPackage = "@psavelis/enterprise-blockchain";
  const root = (await import(rootPackage)) as {
    LedgerService: typeof LedgerService;
  };
  assert.equal(root.LedgerService, LedgerService);
  assert.throws(
    () => new StarknetProofAdapter(createTestContext().clock),
    /requires the optional starknet peer dependency/,
  );
});

test("the ledger verifies the signed final payload against enrolled authority before any posting", async () => {
  const ctx = createTestContext();
  const owner = ctx.dilithium.generateKeyPair(),
    other = ctx.dilithium.generateKeyPair();
  const ledger = new LedgerService(ctx, "test-ledger");
  const from = await ledger.createAccount({
    externalAddress: "Alice",
    assetType: "USD",
    spendingPublicKey: owner.publicKey,
    initialBalance: 100n,
  });
  const to = await ledger.createAccount({
    externalAddress: "Bob",
    assetType: "USD",
    spendingPublicKey: other.publicKey,
  });
  const now = ctx.clock.now();
  const payload: TransactionPayload = {
    ledgerId: ledger.ledgerId,
    txId: "test-1",
    idempotencyKey: "first",
    fromAccountId: from.id,
    toAccountId: to.id,
    amount: "40",
    type: "transfer",
    assetType: "USD",
    createdAt: now,
    expiresAt: now + 120000,
    metadata: { ref: "test" },
  };
  const sign = (p: TransactionPayload, key = owner) => ({
    payload: p,
    signature: ctx.transactionSigning.signPayload(p, key.secretKey),
  });
  const signed = sign(payload);
  await assert.rejects(
    ledger.submitTransaction(sign(payload, other)),
    /authorization refused/,
  );
  await assert.rejects(
    ledger.submitTransaction({
      ...signed,
      payload: { ...payload, metadata: { ref: "changed" } },
    }),
    /authorization refused/,
  );
  await assert.rejects(
    ledger.submitTransaction(
      sign({ ...payload, createdAt: now - 1000, expiresAt: now - 10 }),
    ),
    /validity/,
  );
  await assert.rejects(
    ledger.submitTransaction(
      sign({ ...payload, type: "deposit", fromAccountId: null }, other),
    ),
    /authorization refused/,
  );
  assert.equal((await ledger.getAccount(from.id))!.balance, 100n);
  assert.equal((await ledger.getAccount(to.id))!.balance, 0n);
  const results = await Promise.all([
    ledger.submitTransaction(signed),
    new LedgerService(ctx, ledger.ledgerId).submitTransaction(signed),
  ]);
  assert.deepEqual(results.map((r) => r.isDuplicate).sort(), [false, true]);
  assert.equal(results[0].baseProof.proofId, results[1].baseProof.proofId);
  await assert.rejects(
    ledger.submitTransaction(sign({ ...payload, amount: "10" })),
    /Idempotency/,
  );
  assert.equal((await ledger.getAccount(from.id))!.balance, 60n);
  assert.equal((await ledger.getAccount(to.id))!.balance, 40n);
});
