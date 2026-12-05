import { createHash } from "node:crypto";
import {
  encodeSpendMessage,
  hashScriptLeaf,
  interpretScript,
  MerkleTree,
  type AttestationVerifier,
  type SpendProof,
} from "../../p2mr/src/index";
import type { P2MRProtocolConfig } from "./p2mr-port";

export function mockSpendDomain(
  protocol: string,
  config: P2MRProtocolConfig,
): string {
  return (
    config.spendDomain ??
    createHash("sha256")
      .update(
        JSON.stringify([
          "P2MR_MOCK_V2",
          protocol,
          config.channelName ?? "",
          config.chaincodeName ?? "",
        ]),
      )
      .digest("hex")
  );
}

/** Synchronous verification and debit run in one turn of the mock ledger. */
export function requireMockAuthorization(
  domain: string,
  proof: SpendProof,
  recipient: string,
  output: { merkleRoot: string; value: bigint },
  attestationVerifier?: AttestationVerifier,
): void {
  if (
    !MerkleTree.verify(proof.revealedLeaf, proof.merkleProof, output.merkleRoot)
  )
    throw new Error("Invalid Merkle proof");
  const message = encodeSpendMessage({
    domain,
    outputId: proof.outputId,
    merkleRoot: output.merkleRoot,
    leafHash: hashScriptLeaf(proof.revealedLeaf),
    recipient,
    value: output.value,
  });
  const result = interpretScript({
    leaf: proof.revealedLeaf,
    witness: proof.witness,
    message,
    currentTime: Date.now(),
    ...(attestationVerifier && { attestationVerifier }),
    settlement: true,
  });
  if (!result.valid)
    throw new Error("Script verification failed: " + result.reason);
}
