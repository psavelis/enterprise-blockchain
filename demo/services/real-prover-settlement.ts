import { join } from "node:path";
import { fixture } from "../../examples/stone-verification/fixture";
import type { SettlementOptions, SettlementEvent } from "./types";

export async function* runRealSettlementGenerator({
  scenario,
  rail,
}: SettlementOptions): AsyncGenerator<SettlementEvent> {
  if (scenario !== "cross-border-fx" || rail !== "fiat") {
    yield {
      type: "error",
      error:
        "The enrolled Stone fixture covers cross-border FX on the simulated fiat rail.",
    };
    return;
  }
  const executable = process.env.STONE_VERIFIER,
    hash = process.env.STONE_VERIFIER_SHA256;
  if (!executable || !hash) {
    yield {
      type: "error",
      error:
        "Local Stone verifier is unconfigured. Settlement remains pending.",
    };
    return;
  }
  try {
    const started = Date.now();
    const { block, entry, service, proofId } = await fixture(
      executable,
      hash,
      process.env.STONE_FIXTURE_PATH ??
        join(
          process.cwd(),
          "../examples/stone-verification/debit-proof.json.gz",
        ),
    );
    yield {
      type: "step:start",
      step: 2,
      label: "Verify the enrolled local debit proof",
    };
    const outcome = await service.settleEntry(entry, block);
    const proofHex = Buffer.from(block.finalProof).toString("hex");
    yield {
      type: "proof:report",
      report: {
        timestamp: new Date().toISOString(),
        scenario,
        rail,
        proofId,
        stateRoot: block.stateRoot,
        proofHex,
        txCount: block.txCount,
        proverLatencyMs: Date.now() - started,
        verificationResult: outcome.success ? "VALID" : "INVALID",
        proverType: "stone",
      },
    };
    if (!outcome.success || !("iso20022MessageId" in outcome.result)) {
      yield {
        type: "error",
        error: "Verification failed. No simulated rail posting.",
      };
      return;
    }
    yield { type: "step:complete", step: 2 };
    yield {
      type: "complete",
      result: {
        blockProof: {
          id: proofId,
          txCount: block.txCount,
          stateRoot: block.stateRoot,
          proof: proofHex,
        },
        rails: {
          fiat: {
            messageId: outcome.result.iso20022MessageId,
            date: outcome.result.settlementDate,
          },
        },
        security: { pqVerified: false, mpcActive: false },
      },
    };
  } catch {
    yield {
      type: "error",
      error:
        "Local proof fixture or verifier unavailable. Settlement remains pending.",
    };
  }
}
