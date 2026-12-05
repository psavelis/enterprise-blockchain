import assert from "node:assert/strict";
import { it } from "node:test";
import {
  MerkleTree,
  encodeSpendMessage,
  type ScriptLeaf,
} from "../modules/p2mr/src/index";
import vector from "../examples/quantum-safe-merkle-root-payment/vector-v2.json";

it("reproduces the shared settlement vector and validates the odd branch on every level", () => {
  const tree = new MerkleTree(vector.leaves as ScriptLeaf[]);
  assert.equal(tree.root, vector.root);
  const terms = {
    ...vector,
    merkleRoot: tree.root,
    value: BigInt(vector.value),
  };
  assert.equal(
    Buffer.from(encodeSpendMessage(terms)).toString("hex"),
    vector.messageHex,
  );
  assert.throws(() => encodeSpendMessage({ ...terms, outputId: "a1" }));
  const leaves = [...tree.leaves, ...tree.leaves.slice(0, 2)];
  const odd = new MerkleTree(leaves);
  leaves.forEach((leaf, i) =>
    assert.ok(MerkleTree.verify(leaf, odd.getProof(i), odd.root)),
  );
});
