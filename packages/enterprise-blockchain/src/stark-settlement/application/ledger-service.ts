/**
 * Ledger Service
 *
 * Orchestrates the ZKP ledger operations:
 * - Account management (create, query, update)
 * - Transaction submission with ML-DSA-65 signing
 * - State transition proof generation
 * - Audit logging
 *
 * All transactions are signed with post-quantum ML-DSA-65 signatures.
 *
 * @see domain/ports.ts for port interfaces
 */

import { createHash } from "node:crypto";
import { requireCommercialPaymentProcess } from "../../shared/payment-process-profile.js";

import type {
  AssetType,
  MirrorAccount,
  LedgerTransaction,
  TransactionPayload,
  BaseProof,
} from "../domain/entities.js";
import type { SettlementContext } from "../index.js";
import { StateRoot } from "../domain/value-objects.js";

/**
 * Options for creating a mirror account.
 */
export interface CreateAccountOptions {
  /** External chain address (Solana pubkey, BTC address, fiat account) */
  externalAddress: string;
  /** Authenticated enrollment at the account-creation boundary. */
  spendingPublicKey: Uint8Array;
  /** Asset type */
  assetType: AssetType;
  /** Initial balance (default: 0) */
  initialBalance?: bigint;
  /** Optional metadata */
  metadata?: Record<string, string>;
}

/**
 * Options for submitting a transaction.
 */
export interface SubmitTransactionOptions {
  payload: TransactionPayload;
  signature: Uint8Array;
}

/**
 * Result of submitting a transaction.
 */
export interface SubmitTransactionResult {
  /** The submitted transaction */
  transaction: LedgerTransaction;
  /** The base proof for this transaction */
  baseProof: BaseProof;
  /** Whether this was a duplicate (idempotent replay) */
  isDuplicate: boolean;
}

/**
 * Ledger service for managing accounts and transactions.
 */
export class LedgerService {
  readonly #fundingKey: string | undefined;
  constructor(
    private readonly ctx: SettlementContext,
    readonly ledgerId = "local-stark-ledger",
    fundingPublicKey?: Uint8Array,
  ) {
    this.#fundingKey =
      fundingPublicKey && Buffer.from(fundingPublicKey).toString("base64");
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Account Management
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a new mirror account.
   */
  async createAccount(options: CreateAccountOptions): Promise<MirrorAccount> {
    requireCommercialPaymentProcess("Legacy STARK account enrollment");
    const now = this.ctx.clock.now();
    const id = this.ctx.clock.uuid();

    if (
      !options.spendingPublicKey?.length ||
      (options.initialBalance ?? 0n) < 0n
    )
      throw new Error("Invalid account enrollment");
    const account: MirrorAccount = {
      spendingPublicKey: Buffer.from(options.spendingPublicKey).toString(
        "base64",
      ),
      id,
      externalAddress: options.externalAddress,
      assetType: options.assetType,
      balance: options.initialBalance ?? 0n,
      lastProofRoot: this.getCurrentStateRoot().toString().replace("0x", ""),
      createdAt: now,
      updatedAt: now,
      isActive: true,
      metadata: options.metadata ?? {},
    };

    await this.ctx.ledgerStore.createAccount(account);

    // Emit event
    this.ctx.events.emit({
      type: "transaction:submitted",
      tx: {
        txId: `account-creation-${id}`,
        type: "deposit",
        fromAccountId: null,
        toAccountId: id,
        assetType: options.assetType,
        amount: options.initialBalance ?? 0n,
        idempotencyKey: `account-creation-${id}`,
        mlDsaSignature: new Uint8Array(0),
        mlDsaPublicKeyHash: "",
        status: "finalized",
        metadata: { accountCreation: "true" },
        createdAt: now,
        updatedAt: now,
      },
    });

    return account;
  }

  /**
   * Get an account by ID.
   */
  async getAccount(accountId: string): Promise<MirrorAccount | null> {
    return this.ctx.ledgerStore.getAccount(accountId);
  }

  /**
   * Get an account by external address and asset type.
   */
  async getAccountByAddress(
    externalAddress: string,
    assetType: AssetType,
  ): Promise<MirrorAccount | null> {
    return this.ctx.ledgerStore.getAccountByAddress(externalAddress, assetType);
  }

  /**
   * Get all accounts for an asset type.
   */
  async getAccountsByAssetType(
    assetType: AssetType,
  ): Promise<readonly MirrorAccount[]> {
    return this.ctx.ledgerStore.getAccountsByAssetType(assetType);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Transaction Submission
  // ─────────────────────────────────────────────────────────────────────────

  /** Verify the enrolled authority and atomically record the proved transaction. */
  async submitTransaction(
    options: SubmitTransactionOptions,
  ): Promise<SubmitTransactionResult> {
    requireCommercialPaymentProcess("Legacy STARK ledger posting");
    // Snapshot data before awaiting storage or proof generation.
    const payload = structuredClone(options.payload);
    const signature = Uint8Array.from(options.signature);
    const {
      txId,
      type,
      fromAccountId,
      toAccountId,
      idempotencyKey,
      assetType,
      createdAt,
      expiresAt,
    } = payload;
    if (
      !txId ||
      !idempotencyKey ||
      payload.ledgerId !== this.ledgerId ||
      !Number.isSafeInteger(createdAt) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= createdAt ||
      typeof payload.amount !== "string" ||
      !/^[1-9][0-9]*$/.test(payload.amount) ||
      !payload.metadata ||
      typeof payload.metadata !== "object" ||
      Array.isArray(payload.metadata) ||
      Object.values(payload.metadata).some((v) => typeof v !== "string")
    )
      throw new Error("Invalid signed transaction fields");
    const validAccounts =
      type === "deposit"
        ? fromAccountId === null && !!toAccountId
        : type === "withdrawal"
          ? !!fromAccountId && toAccountId === null
          : type === "transfer" &&
            !!fromAccountId &&
            !!toAccountId &&
            fromAccountId !== toAccountId;
    if (!validAccounts)
      throw new Error("Invalid accounts for transaction type");

    const source = fromAccountId
      ? await this.ctx.ledgerStore.getAccount(fromAccountId)
      : null;
    const target = toAccountId
      ? await this.ctx.ledgerStore.getAccount(toAccountId)
      : null;
    if (
      (fromAccountId &&
        (!source || !source.isActive || source.assetType !== assetType)) ||
      (toAccountId &&
        (!target || !target.isActive || target.assetType !== assetType))
    )
      throw new Error("Invalid or inactive transaction account");
    const key =
      type === "deposit" ? this.#fundingKey : source?.spendingPublicKey;
    if (
      !key ||
      !this.ctx.transactionSigning.verifyPayload(
        payload,
        signature,
        Buffer.from(key, "base64"),
      )
    )
      throw new Error("Account authorization refused");
    const digest = createHash("sha256")
      .update(this.ctx.transactionSigning.serializePayload(payload))
      .digest("hex");
    const duplicate = async (): Promise<
      SubmitTransactionResult | undefined
    > => {
      const [existing] =
        await this.ctx.ledgerStore.getTransactionsByIdempotencyKey(
          idempotencyKey,
        );
      if (!existing) return undefined;
      if (existing.authorizationDigest !== digest || !existing.proofId)
        throw new Error("Idempotency key belongs to a different transaction");
      const proof = await this.ctx.ledgerStore.getBaseProof(existing.proofId);
      if (!proof) throw new Error("Stored transaction has no proof");
      return { transaction: existing, baseProof: proof, isDuplicate: true };
    };
    const replay = await duplicate();
    if (replay) return replay;
    const now = this.ctx.clock.now();
    if (createdAt > now || now >= expiresAt)
      throw new Error("Transaction outside validity window");
    const amount = BigInt(payload.amount);
    if (source && source.balance < amount)
      throw new Error("Insufficient balance");
    const transaction: LedgerTransaction = {
      txId,
      type,
      fromAccountId,
      toAccountId,
      idempotencyKey,
      assetType,
      amount,
      createdAt,
      updatedAt: now,
      expiresAt,
      status: "proved",
      mlDsaSignature: signature,
      mlDsaPublicKeyHash: this.ctx.dilithium.hashPublicKey(
        Buffer.from(key, "base64"),
      ),
      metadata: payload.metadata,
      authorizationDigest: digest,
    };
    const before = this.getCurrentStateRoot();
    const after = before.hash(Buffer.from(digest, "hex"));
    const proof = await this.ctx.starkProver.generateBaseProof(
      transaction,
      before.value,
      after.value,
    );
    if (this.ctx.clock.now() >= expiresAt)
      throw new Error("Transaction expired before posting");
    const proved = { ...transaction, proofId: proof.proofId };
    const committed = await this.ctx.ledgerStore.commitPosting(
      proved,
      proof,
      before.value,
      after.value,
    );
    if (!committed) {
      const concurrent = await duplicate();
      if (concurrent) return concurrent;
      throw new Error(
        "Ledger changed during proof generation; retry the signed transaction",
      );
    }
    await this.ctx.auditLog.append({
      eventType: "transaction_submitted",
      entityId: txId,
      entityType: "transaction",
      actor: transaction.mlDsaPublicKeyHash,
      timestamp: now,
      data: {
        type,
        assetType,
        amount: payload.amount,
        preStateRoot: before.value,
        postStateRoot: after.value,
      },
    });
    this.ctx.events.emit({ type: "transaction:submitted", tx: proved });
    this.ctx.events.emit({ type: "proof:base:generated", proof });
    return { transaction: proved, baseProof: proof, isDuplicate: false };
  }

  /**
   * Get pending transactions that need proof generation.
   */
  async getPendingTransactions(
    limit = 1000,
  ): Promise<readonly LedgerTransaction[]> {
    return this.ctx.ledgerStore.getPendingTransactions(limit);
  }

  /**
   * Get the current state root.
   */
  getCurrentStateRoot(): StateRoot {
    return StateRoot.fromHex(this.ctx.ledgerStore.getStateRoot());
  }
}
