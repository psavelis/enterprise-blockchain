import assert from "node:assert/strict";
import test from "node:test";
import type {
  LedgerTransaction,
  OutboxEntry,
  StarkProofGeneratorPort,
  SubmitTransactionOptions,
  Tier2BlockProof,
  TransactionPayload,
} from "../modules/stark-settlement/src/index.js";

const sdkName = "@psavelis/enterprise-blockchain/stark-settlement";
const {
  createDefaultContext,
  createProductionContext,
  createTestContext,
  LedgerService,
  AggregatorService,
  SettlementService,
  StoneProofAdapter,
  MockStarkAdapter,
  FlexibleMockStarkAdapter,
  StarknetProofAdapter,
  BitcoinTestnetAdapter,
  MockBitcoinAdapter,
  SolanaDevnetAdapter,
  MockSolanaAdapter,
  FiatMockAdapter,
  MockFiatAdapter,
  DilithiumSigningAdapter,
  MockDilithiumAdapter,
  TransactionSigningAdapter,
  createTransactionSigningAdapter,
  defaultDilithiumAdapter,
} =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(
        sdkName
      )) as typeof import("../modules/stark-settlement/src/index.js"))
    : await import("../modules/stark-settlement/src/index.js");

test("strict SDK rejects legacy proof dispatch and all built-in rail simulators before effects", async (t) => {
  const original = process.env.PAYMENT_PROFILE;
  const commercial = createTestContext();
  const ledger = new LedgerService(commercial);
  const aggregator = new AggregatorService(commercial);
  const settlement = new SettlementService(commercial);
  const verifier = new StoneProofAdapter(commercial.clock);
  const simulators: StarkProofGeneratorPort[] = [
    new MockStarkAdapter(commercial.clock),
    new FlexibleMockStarkAdapter(commercial.clock),
  ];
  if (process.env.PAYMENT_PACKED_SDK !== "1")
    simulators.push(new StarknetProofAdapter(commercial.clock));
  const markProcessing = t.mock.method(
    commercial.outboxStore,
    "markProcessing",
  );
  const verifyBlock = t.mock.method(commercial.starkProver, "verifyBlockProof");
  const accountWrite = t.mock.method(commercial.ledgerStore, "createAccount");
  const posting = t.mock.method(commercial.ledgerStore, "commitPosting");
  const baseProofs = t.mock.method(
    commercial.ledgerStore,
    "getUnaggregatedBaseProofs",
  );
  const prove = t.mock.method(commercial.starkProver, "generateBaseProof");
  const tier1 = t.mock.method(commercial.starkProver, "aggregateTier1");
  const tier2 = t.mock.method(commercial.starkProver, "aggregateTier2");
  const append = t.mock.method(commercial.outboxStore, "appendEntry");
  const account = {
    assetType: "SOL" as const,
    externalAddress: "synthetic-mirror-account",
    spendingPublicKey: commercial.dilithium.generateKeyPair().publicKey,
  };
  const entry = {} as OutboxEntry;
  const block = {} as Tier2BlockProof;
  const strictRefusal = /unavailable in the strict payment profile/;
  process.env.PAYMENT_PROFILE = "cnsa-2.0";
  try {
    assert.throws(() => createDefaultContext(), strictRefusal);
    assert.throws(() => createProductionContext(), strictRefusal);
    await assert.rejects(ledger.createAccount(account), strictRefusal);
    await assert.rejects(
      ledger.submitTransaction({} as SubmitTransactionOptions),
      strictRefusal,
    );
    await assert.rejects(aggregator.processAggregation(), strictRefusal);
    await assert.rejects(aggregator.processToBlockProof(), strictRefusal);
    await assert.rejects(aggregator.aggregateTier1([]), strictRefusal);
    await assert.rejects(aggregator.aggregateTier2([]), strictRefusal);
    await assert.rejects(
      aggregator.createOutboxEntries(block, new Map()),
      strictRefusal,
    );
    await assert.rejects(aggregator.verifyBlockProof(block), strictRefusal);
    for (const operation of [
      accountWrite,
      posting,
      baseProofs,
      prove,
      tier1,
      tier2,
      append,
      verifyBlock,
    ]) {
      assert.equal(operation.mock.callCount(), 0);
    }
    assert.equal(await ledger.getAccount("historical-reconciliation"), null);
    t.diagnostic(
      "Direct legacy ledger and proof operations refused before effects",
    );
    await assert.rejects(verifier.connect(), strictRefusal);
    assert.throws(() => new MockStarkAdapter(commercial.clock), strictRefusal);
    assert.throws(
      () => new FlexibleMockStarkAdapter(commercial.clock),
      strictRefusal,
    );
    assert.throws(
      () => new StarknetProofAdapter(commercial.clock),
      strictRefusal,
    );
    for (const simulator of simulators) {
      assert.equal(simulator.proofMode, "mock");
      await assert.rejects(
        simulator.generateBaseProof({} as LedgerTransaction, "", ""),
        strictRefusal,
      );
      await assert.rejects(simulator.aggregateTier1([]), strictRefusal);
      await assert.rejects(simulator.aggregateTier2([]), strictRefusal);
      await assert.rejects(simulator.verifyBlockProof(block), strictRefusal);
      await assert.rejects(simulator.getVerificationKeyHash(), strictRefusal);
    }
    t.diagnostic("Direct simulated proof adapters refused strict operations");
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
    for (const simulator of simulators) {
      assert.match(await simulator.getVerificationKeyHash(), /^[a-f0-9]{64}$/);
    }
    assert.equal((await ledger.createAccount(account)).balance, 0n);
    assert.equal((await aggregator.processAggregation()).blockGenerated, false);
    assert.deepEqual((await settlement.settleAllRails(block)).results, []);
  } finally {
    if (original === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = original;
  }
});

test("strict SDK refuses legacy settlement signing through direct adapters", (t) => {
  const original = process.env.PAYMENT_PROFILE;
  try {
    process.env.PAYMENT_PROFILE = "commercial";
    const payload: TransactionPayload = {
      ledgerId: "synthetic-signing-ledger",
      txId: "synthetic-signing-transaction",
      type: "transfer",
      fromAccountId: "source",
      toAccountId: "beneficiary",
      assetType: "SOL",
      amount: "1",
      idempotencyKey: "synthetic-signing-reference",
      createdAt: 100,
      expiresAt: 200,
      metadata: {},
    };
    const signatures = new DilithiumSigningAdapter();
    const mockSignatures = new MockDilithiumAdapter();
    const standard = createTransactionSigningAdapter();
    const injected = new TransactionSigningAdapter(signatures);
    const keys = signatures.generateKeyPair();
    const signature = standard.signPayload(payload, keys.secretKey);
    assert.ok(standard.verifyPayload(payload, signature, keys.publicKey));
    const serialized = injected.serializePayload(payload);
    assert.ok(signatures.verify(serialized, signature, keys.publicKey));
    const mockKeys = mockSignatures.generateKeyPair();
    const mockSignature = mockSignatures.sign(serialized, mockKeys.secretKey);
    assert.ok(
      mockSignatures.verify(serialized, mockSignature, mockKeys.publicKey),
    );

    const underlyingSign = t.mock.method(signatures, "sign");
    const underlyingVerify = t.mock.method(signatures, "verify");
    const strictRefusal = /unavailable in the strict payment profile/;
    process.env.PAYMENT_PROFILE = "cnsa-2.0";
    for (const adapter of [
      signatures,
      defaultDilithiumAdapter,
      mockSignatures,
    ]) {
      assert.throws(() => adapter.generateKeyPair(), strictRefusal);
      assert.throws(
        () => adapter.sign(serialized, keys.secretKey),
        strictRefusal,
      );
      assert.throws(
        () => adapter.verify(serialized, signature, keys.publicKey),
        strictRefusal,
      );
    }
    underlyingSign.mock.resetCalls();
    underlyingVerify.mock.resetCalls();
    for (const adapter of [standard, injected]) {
      assert.throws(
        () => adapter.signPayload(payload, keys.secretKey),
        strictRefusal,
      );
      assert.throws(
        () => adapter.verifyPayload(payload, signature, keys.publicKey),
        strictRefusal,
      );
      assert.deepEqual(adapter.serializePayload(payload), serialized);
    }
    assert.equal(underlyingSign.mock.callCount(), 0);
    assert.equal(underlyingVerify.mock.callCount(), 0);
    t.diagnostic(
      "Direct legacy settlement signing refused before invoking any signer",
    );
    process.env.PAYMENT_PROFILE = "commercial";
    assert.ok(injected.verifyPayload(payload, signature, keys.publicKey));
  } finally {
    if (original === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = original;
  }
});
