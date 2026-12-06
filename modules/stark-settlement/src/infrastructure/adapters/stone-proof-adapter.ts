import { requireCommercialPaymentProcess } from "../../../../shared/src/payment-process-profile.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { OutboxEntry, Tier2BlockProof } from "../../domain/entities.js";
import type { ClockPort, StarkProofGeneratorPort } from "../../domain/ports.js";

const run = promisify(execFile);
const sha256 = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");

type Spend = Pick<
  OutboxEntry,
  "entryId" | "assetType" | "netTransfers" | "blockProofId"
>;

/** Install independently of proof submissions. Only this exact AIR statement is enrolled. */
export interface StoneVerificationProfile {
  executable: string;
  verifierSha256: string;
  statementSha256: string;
  expectedSpend: Spend;
}

export interface StoneProofAdapterConfig {
  profile?: StoneVerificationProfile;
  proofTimeoutMs?: number;
  tier1BatchSize?: number;
  tier2BatchSize?: number;
  /** Legacy prover configuration. Recursive proof generation needs an external integration. */
  proverEndpoint?: string;
  connectionTimeoutMs?: number;
  cairoArtifactsPath?: string;
  maxRetries?: number;
  verbose?: boolean;
}

interface PublicCell {
  address: number;
  page: number;
  value: string;
}
interface StoneProof {
  public_input: {
    memory_segments: { output: { begin_addr: number; stop_ptr: number } };
    public_memory: PublicCell[];
  };
  proof_parameters: unknown;
  proof_hex: string;
}

function operationDigest(block: Tier2BlockProof, entry: Spend): string {
  return sha256(
    JSON.stringify([
      "stone-settlement/v1",
      block.blockProofId,
      block.blockNumber.toString(),
      block.txCount,
      block.stateRoot,
      block.tier1ProofIds,
      block.idempotencyKeys,
      [
        entry.entryId,
        entry.assetType,
        entry.netTransfers.map((t) => [
          t.externalAddress,
          t.netAmount.toString(),
        ]),
      ],
    ]),
  );
}

/** Verify an externally produced Stone proof with the installed local CPU AIR verifier. */
export class StoneProofAdapter implements StarkProofGeneratorPort {
  readonly proofMode = "stone" as const;
  private connected = false;
  constructor(_clock: ClockPort, config: StoneProofAdapterConfig = {}) {
    this.config = structuredClone(config);
  }
  private readonly config: StoneProofAdapterConfig;

  private async checkVerifier(): Promise<StoneVerificationProfile> {
    requireCommercialPaymentProcess("Legacy Stone proof verifier");
    const profile = this.config.profile;
    if (
      !profile ||
      !isAbsolute(profile.executable) ||
      sha256(await readFile(profile.executable)) !== profile.verifierSha256
    )
      throw new Error(
        "Local Stone verifier is unavailable or differs from installed profile",
      );
    await access(profile.executable, constants.X_OK);
    return profile;
  }

  async connect(): Promise<void> {
    await this.checkVerifier();
    this.connected = true;
  }
  disconnect(): Promise<void> {
    this.connected = false;
    return Promise.resolve();
  }
  async getVerificationKeyHash(): Promise<string> {
    const p = await this.checkVerifier();
    // Stone is transparent. This identifies the trusted verifier and complete AIR statement.
    return sha256(
      JSON.stringify([
        "stone-verification/v1",
        p.verifierSha256,
        p.statementSha256,
      ]),
    );
  }
  getBatchSizes() {
    return {
      tier1: this.config.tier1BatchSize ?? 128,
      tier2: this.config.tier2BatchSize ?? 64,
    };
  }
  getMetrics() {
    return {
      connected: this.connected,
      proofCount: 0,
      averageProofTimeMs: 0,
      lastError: null,
    };
  }

  generateBaseProof: StarkProofGeneratorPort["generateBaseProof"] = () =>
    Promise.reject(
      new Error("External Stone prover required for state transitions"),
    );
  aggregateTier1: StarkProofGeneratorPort["aggregateTier1"] = () =>
    Promise.reject(
      new Error("External recursive Stone prover required for tier 1"),
    );
  aggregateTier2: StarkProofGeneratorPort["aggregateTier2"] = () =>
    Promise.reject(
      new Error("External recursive Stone prover required for tier 2"),
    );

  async verifyBlockProof(
    block: Tier2BlockProof,
    entry = this.config.profile?.expectedSpend,
  ): Promise<boolean> {
    let dir: string | undefined;
    try {
      if (
        !entry ||
        entry.blockProofId !== block.blockProofId ||
        block.finalProof.byteLength > 16 * 1024 * 1024
      )
        return false;
      const profile = await this.checkVerifier();
      const proof = JSON.parse(
        Buffer.from(block.finalProof).toString("utf8"),
      ) as StoneProof;
      // The pin covers program memory, execution pointers, output, layout and FRI security parameters.
      if (
        sha256(JSON.stringify([proof.public_input, proof.proof_parameters])) !==
        profile.statementSha256
      )
        return false;
      const seg = proof.public_input.memory_segments.output;
      if (
        seg.stop_ptr - seg.begin_addr !== 5 ||
        block.publicInputs.length !== 5
      )
        return false;
      const output = Array.from({ length: 5 }, (_, i) => {
        const cell = proof.public_input.public_memory.find(
          (c) => c.address === seg.begin_addr + i && c.page === 0,
        );
        if (!cell) throw new Error("Missing public output");
        return BigInt(cell.value);
      });
      if (!output.every((v, i) => v === BigInt(block.publicInputs[i]!)))
        return false;
      const digest = operationDigest(block, entry);
      if (
        output[0] !== BigInt("0x" + digest.slice(0, 32)) ||
        output[1] !== BigInt("0x" + digest.slice(32))
      )
        return false;
      const total = entry.netTransfers.reduce(
        (sum, t) => sum + t.netAmount,
        0n,
      );
      if (
        entry.netTransfers.some((t) => t.netAmount <= 0n) ||
        output[3] !== total ||
        output[2]! - total !== output[4]
      )
        return false;
      dir = await mkdtemp(join(tmpdir(), "settlement-stone-"));
      const path = join(dir, "proof.json");
      // Pass exactly the parsed representation used for policy checks to Stone.
      await writeFile(
        path,
        JSON.stringify({
          proof_hex: proof.proof_hex,
          proof_parameters: proof.proof_parameters,
          public_input: proof.public_input,
        }),
        { mode: 0o600 },
      );
      await run(profile.executable, ["--in_file=" + path], {
        timeout: this.config.proofTimeoutMs ?? 30_000,
        maxBuffer: 1024 * 1024,
      });
      return true;
    } catch {
      return false;
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }
}

export function createStoneProofAdapter(
  clock: ClockPort,
  config?: StoneProofAdapterConfig,
): StarkProofGeneratorPort {
  return new StoneProofAdapter(clock, config);
}
