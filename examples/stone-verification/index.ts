import assert from "node:assert/strict";
import { fixture } from "./fixture.js";
const path = new URL("./debit-proof.json.gz", import.meta.url);
const executable = process.env.STONE_VERIFIER;
const digest = process.env.STONE_VERIFIER_SHA256;
if (!executable || !digest)
  throw new Error(
    "Configure STONE_VERIFIER and STONE_VERIFIER_SHA256 (see README)",
  );
const ok = await fixture(executable, digest, path);
assert((await ok.service.settleEntry(ok.entry, ok.block)).success);
assert.equal(ok.fiat.settlements.length, 1);
console.log(
  "Stone verified the enrolled 100 - 10 = 90 debit; local USD simulator posted once",
);
const mismatch = await fixture(executable, digest, path);
assert(
  !(
    await mismatch.service.settleEntry(
      {
        ...mismatch.entry,
        netTransfers: [{ externalAddress: "other", netAmount: 10n }],
      },
      mismatch.block,
    )
  ).success,
);
assert.equal(mismatch.fiat.settlements.length, 0);
const invalid = await fixture(executable, digest, path);
const altered = JSON.parse(
  Buffer.from(invalid.block.finalProof).toString(),
) as { proof_hex: string };
altered.proof_hex = altered.proof_hex.slice(0, -16);
assert(
  !(
    await invalid.service.settleEntry(invalid.entry, {
      ...invalid.block,
      finalProof: Buffer.from(JSON.stringify(altered)),
    })
  ).success,
);
assert.equal(invalid.fiat.settlements.length, 0);
const down = await fixture("/unavailable/stone-verifier", digest, path);
assert(!(await down.service.settleEntry(down.entry, down.block)).success);
assert.equal(down.fiat.settlements.length, 0);
console.log(
  "Changed beneficiary, invalid proof and unavailable verifier each produced zero postings",
);
