import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createTestContext,
  StarknetProofAdapter,
  type LedgerTransaction,
} from "../modules/stark-settlement/src/index.js";

test("the commercial Starknet fixture preserves its Pedersen commitment", async (t) => {
  const originalProfile = process.env.PAYMENT_PROFILE;
  t.after(() => {
    if (originalProfile === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = originalProfile;
  });
  process.env.PAYMENT_PROFILE = "commercial";

  const { clock } = createTestContext();
  const adapter = new StarknetProofAdapter(clock);
  const timestamp = clock.now();
  const transaction: LedgerTransaction = {
    txId: "synthetic-commercial-peer-check",
    type: "transfer",
    fromAccountId: "synthetic-sender",
    toAccountId: "synthetic-recipient",
    assetType: "SOL",
    amount: 25n,
    idempotencyKey: "synthetic-order-01",
    mlDsaSignature: new Uint8Array(),
    mlDsaPublicKeyHash: "",
    status: "pending",
    metadata: {},
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const before = "1".padStart(64, "0");
  const after = "2".padStart(64, "0");
  const fixture = await adapter.generateBaseProof(transaction, before, after);

  assert.equal(adapter.proofMode, "mock");
  assert.equal(fixture.starkProof.byteLength, 1024);
  assert.equal(
    createHash("sha384").update(fixture.starkProof).digest("hex"),
    "dada0e0e1c54b56e918d6c6d0862b776dc6f762d4f98e26dfefc95dc6a0a07f812d8ece8a23bb37d8d5e9ca0f99c4164",
  );
});
