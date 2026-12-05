import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { SettlementService } from "../../modules/stark-settlement/src/application/settlement-service";
import { StoneProofAdapter } from "../../modules/stark-settlement/src/infrastructure/adapters/stone-proof-adapter";
import { SystemClock } from "../../modules/stark-settlement/src/infrastructure/adapters/clock-adapter";
import { MockFiatAdapter } from "../../modules/stark-settlement/src/infrastructure/adapters/fiat-adapter";
import { InMemoryAuditLog } from "../../modules/stark-settlement/src/infrastructure/adapters/audit-adapter";
import { InMemoryEventEmitter } from "../../modules/stark-settlement/src/infrastructure/adapters/event-emitter-adapter";
import { InMemoryLedgerStore } from "../../modules/stark-settlement/src/infrastructure/persistence/ledger-store";
import { InMemoryOutboxStore } from "../../modules/stark-settlement/src/infrastructure/persistence/outbox-store";
import type {
  OutboxEntry,
  Tier2BlockProof,
} from "../../modules/stark-settlement/src/domain/entities";

export async function fixture(
  executable: string,
  verifierSha256: string,
  proofFile: string | URL,
) {
  const proof = gunzipSync(await readFile(proofFile), {
    maxOutputLength: 2 * 1024 * 1024,
  });
  const entry: OutboxEntry = {
    blockProofId: "fixture-block",
    entryId: "usd-transfer",
    assetType: "USD",
    netTransfers: [{ externalAddress: "test-beneficiary", netAmount: 10n }],
    status: "pending",
    retryCount: 0,
    maxRetries: 3,
    createdAt: 0,
    settledAt: null,
    settlementTxId: null,
    errorMessage: null,
    offset: 0n,
  };
  const block: Tier2BlockProof = {
    blockProofId: entry.blockProofId,
    blockNumber: 0n,
    txCount: 1,
    tier1ProofIds: ["fixture-tier1"],
    idempotencyKeys: ["fixture-payment"],
    createdAt: 0,
    stateRoot: "5a".padStart(64, "0"),
    finalProof: proof,
    publicInputs: [
      "0xeb239509e102d91c87cca1faf0ead7c1",
      "0x66dab61741513c82a5cf88c513017398",
      "0x64",
      "0xa",
      "0x5a",
    ],
  };
  const clock = new SystemClock();
  const ctx = {
    clock,
    ledgerStore: new InMemoryLedgerStore(),
    outboxStore: new InMemoryOutboxStore(),
    auditLog: new InMemoryAuditLog(),
    events: new InMemoryEventEmitter(),
    starkProver: new StoneProofAdapter(clock, {
      profile: {
        executable,
        verifierSha256,
        statementSha256:
          "8d0e360f4d8900ee51c37f1d236f8a7452021cf343399c34ace56d0128e2981f",
        expectedSpend: entry,
      },
    }),
  };
  const fiat = new MockFiatAdapter(ctx.clock);
  const service = new SettlementService(ctx);
  service.setFiatAdapter(fiat);
  await ctx.outboxStore.appendEntry(entry);
  return {
    ctx,
    service,
    fiat,
    entry,
    block,
    proofId: createHash("sha256").update(proof).digest("hex"),
  };
}
