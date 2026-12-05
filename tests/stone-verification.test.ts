import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "../examples/stone-verification/fixture.js";

const proofFile = new URL(
  "../examples/stone-verification/debit-proof.json.gz",
  import.meta.url,
);
test("the Stone settlement boundary refuses an unavailable local verifier", async () => {
  const f = await fixture("/unavailable/stone", "0".repeat(64), proofFile);
  const result = await f.service.settleEntry(f.entry, f.block);
  assert(!result.success);
  assert.equal(f.fiat.settlements.length, 0);
});
test("settlement snapshots must be independent of caller mutation", async () => {
  const f = await fixture("/unavailable/stone", "0".repeat(64), proofFile);
  const transfer = { externalAddress: "verified-beneficiary", netAmount: 10n };
  const input = { ...f.entry, netTransfers: [transfer] };
  f.ctx.starkProver.verifyBlockProof = (_block, entry) =>
    Promise.resolve(
      entry?.netTransfers[0]?.externalAddress === "verified-beneficiary",
    );
  const pending = f.service.settleEntry(input, f.block);
  transfer.externalAddress = "later-change";
  assert((await pending).success);
  assert.equal(
    f.fiat.settlements[0]?.transfers[0]?.externalAddress,
    "verified-beneficiary",
  );
});
