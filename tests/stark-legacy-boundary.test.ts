import assert from "node:assert/strict";
import test from "node:test";
import type {
  OutboxEntry,
  Tier2BlockProof,
} from "../modules/stark-settlement/src/index.js";

const sdkName = "@psavelis/enterprise-blockchain/stark-settlement";
const {
  createDefaultContext,
  createProductionContext,
  createTestContext,
  SettlementService,
  StoneProofAdapter,
  BitcoinTestnetAdapter,
  MockBitcoinAdapter,
  SolanaDevnetAdapter,
  MockSolanaAdapter,
  FiatMockAdapter,
  MockFiatAdapter,
} =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(
        sdkName
      )) as typeof import("../modules/stark-settlement/src/index.js"))
    : await import("../modules/stark-settlement/src/index.js");

test("strict SDK rejects legacy proof dispatch and all built-in rail simulators before effects", async (t) => {
  const original = process.env.PAYMENT_PROFILE;
  const commercial = createTestContext();
  const settlement = new SettlementService(commercial);
  const verifier = new StoneProofAdapter(commercial.clock);
  const markProcessing = t.mock.method(
    commercial.outboxStore,
    "markProcessing",
  );
  const verifyBlock = t.mock.method(commercial.starkProver, "verifyBlockProof");
  const entry = {} as OutboxEntry;
  const block = {} as Tier2BlockProof;
  const strictRefusal = /unavailable in the strict payment profile/;
  process.env.PAYMENT_PROFILE = "cnsa-2.0";
  try {
    assert.throws(() => createDefaultContext(), strictRefusal);
    assert.throws(() => createProductionContext(), strictRefusal);
    await assert.rejects(verifier.connect(), strictRefusal);
    await assert.rejects(settlement.settleEntry(entry, block), strictRefusal);
    await assert.rejects(settlement.settleAllRails(block), strictRefusal);
    await assert.rejects(settlement.processRetries(), strictRefusal);
    await assert.rejects(settlement.getHealth(), strictRefusal);
    assert.equal(markProcessing.mock.callCount(), 0);
    assert.equal(verifyBlock.mock.callCount(), 0);

    const { clock } = commercial;
    for (const adapter of [
      new BitcoinTestnetAdapter(clock),
      new MockBitcoinAdapter(clock),
    ])
      await assert.rejects(
        adapter.executeBatchedSpend([], block),
        strictRefusal,
      );
    for (const adapter of [
      new SolanaDevnetAdapter(clock),
      new MockSolanaAdapter(clock),
    ])
      await assert.rejects(
        adapter.executeBatchedTransfer([], block),
        strictRefusal,
      );
    for (const adapter of [
      new FiatMockAdapter(clock),
      new MockFiatAdapter(clock),
    ])
      await assert.rejects(adapter.executeTransfer([], block), strictRefusal);

    process.env.PAYMENT_PROFILE = "cnsa-typo";
    assert.throws(
      () => createDefaultContext(),
      /Unknown configured payment profile/,
    );
    process.env.PAYMENT_PROFILE = "commercial";
    assert.ok(createDefaultContext());
    assert.deepEqual((await settlement.settleAllRails(block)).results, []);
  } finally {
    if (original === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = original;
  }
});
