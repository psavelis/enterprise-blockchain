import { requireCommercialPaymentProcess } from "../../../shared/src/payment-process-profile.js";
import { Contract, getBytes, type Signer } from "ethers";
import {
  MerkleTree,
  hashScriptLeaf,
  interpretScript,
  type SpendProof,
  type AttestationVerifier,
} from "../../../p2mr/src/index";

export interface VerifiedSpend {
  expiresAt: number;
  signature: string;
}
export interface SpendAuthority {
  authorize(proof: SpendProof, recipient: string): Promise<VerifiedSpend>;
}

/** The operator runs this verifier with its own chain provider, registry and signing handle. */
export class BesuSpendAuthority implements SpendAuthority {
  readonly #registry: Contract;

  constructor(
    private readonly signer: Signer,
    registryAddress: string,
    private readonly attestationVerifier?: AttestationVerifier,
  ) {
    requireCommercialPaymentProcess("Commercial Besu P2MR authority");
    this.#registry = new Contract(
      registryAddress,
      [
        "function getOutput(bytes32) view returns (tuple(bytes32 merkleRoot,uint256 value,address creator,uint256 createdAt,bytes32 metadataHash,bool spent))",
        "function spendMessageV2(bytes32,bytes32,address) view returns (bytes)",
        "function decisionDigest(bytes32,bytes32,address,uint64) view returns (bytes32)",
      ],
      signer,
    );
  }

  async authorize(
    proof: SpendProof,
    recipient: string,
  ): Promise<VerifiedSpend> {
    requireCommercialPaymentProcess("Commercial Besu P2MR authority");
    // Snapshot caller-owned arrays before reading the chain asynchronously.
    proof = structuredClone(proof);
    const block = await this.signer.provider?.getBlock("latest");
    if (!block) throw new Error("Missing trusted block time");
    const id = "0x" + proof.outputId.replace(/^0x/, "");
    const leaf = "0x" + hashScriptLeaf(proof.revealedLeaf);
    const snapshot = { blockTag: block.number };
    const output = (await this.#registry.getFunction("getOutput")(
      id,
      snapshot,
    )) as { merkleRoot: string; createdAt: bigint; spent: boolean };
    if (
      !output.createdAt ||
      output.spent ||
      !MerkleTree.verify(
        proof.revealedLeaf,
        proof.merkleProof,
        output.merkleRoot.slice(2),
      )
    )
      throw new Error("No matching unspent output");
    const message = getBytes(
      String(
        await this.#registry.getFunction("spendMessageV2")(
          id,
          leaf,
          recipient,
          snapshot,
        ),
      ),
    );
    const result = interpretScript({
      leaf: proof.revealedLeaf,
      witness: proof.witness,
      message,
      currentTime: block.timestamp * 1000,
      ...(this.attestationVerifier && {
        attestationVerifier: this.attestationVerifier,
      }),
      settlement: true,
    });
    if (!result.valid)
      throw new Error("Script verification failed: " + result.reason);
    const expiresAt = block.timestamp + 60;
    const digest = getBytes(
      String(
        await this.#registry.getFunction("decisionDigest")(
          id,
          leaf,
          recipient,
          expiresAt,
          snapshot,
        ),
      ),
    );
    return { expiresAt, signature: await this.signer.signMessage(digest) };
  }
}
