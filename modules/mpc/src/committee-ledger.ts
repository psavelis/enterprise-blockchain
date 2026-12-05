import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { MlDsaSigner } from "./dsa.js";
import {
  CNSA_PAYMENT,
  paymentProfile,
  paymentSigningKeySize,
  type PaymentProfile,
} from "./payment-profile.js";

export interface PaymentOrder {
  instructionHash: string;
  source: string;
  beneficiary: string;
  currency: "EUR";
  cents: number;
  nonce: string;
  expiresAt: number;
}
export interface Officer {
  id: string;
  publicKey: string;
}
export interface Approval {
  officer: string;
  signature: string;
}

export function paymentOrderBytes(
  order: PaymentOrder,
  profile: PaymentProfile = "commercial",
): Buffer {
  const config = paymentProfile(profile);
  const strict = config === CNSA_PAYMENT;
  const hash = strict ? /^[a-f0-9]{96}$/ : /^[a-f0-9]{64}$/;
  if (
    !hash.test(order.instructionHash) ||
    !order.source ||
    !order.beneficiary ||
    order.source === order.beneficiary ||
    order.currency !== "EUR" ||
    !Number.isSafeInteger(order.cents) ||
    order.cents <= 0 ||
    !order.nonce ||
    !Number.isSafeInteger(order.expiresAt)
  )
    throw new Error("Invalid payment order");
  return Buffer.from(
    JSON.stringify([
      ...(strict
        ? [
            "payment-approval/v2",
            config.name,
            config.signature,
            config.encapsulation,
            config.cipher,
            config.digest,
          ]
        : ["payment-approval/v1"]),
      order.instructionHash,
      order.source,
      order.beneficiary,
      order.currency,
      order.cents,
      order.nonce,
      order.expiresAt,
    ]),
  );
}

export class CommitteeLedger {
  readonly #db: DatabaseSync;
  readonly #roster: Officer[];
  readonly #dsa = new MlDsaSigner();
  constructor(
    file: string,
    roster: readonly Officer[],
    private readonly now = Date.now,
    readonly profile: PaymentProfile = "commercial",
  ) {
    this.#roster = roster
      .map((o) => ({
        id: o.id,
        publicKey: Buffer.from(o.publicKey, "base64").toString("base64"),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const keySize = paymentSigningKeySize(profile);
    if (
      roster.length !== 3 ||
      this.#roster.some(
        (o) => !o.id || Buffer.from(o.publicKey, "base64").length !== keySize,
      ) ||
      new Set(this.#roster.map((o) => o.id)).size !== 3 ||
      new Set(this.#roster.map((o) => o.publicKey)).size !== 3
    )
      throw new Error("Three distinct enrolled officers required");
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS policy(id INTEGER PRIMARY KEY CHECK(id=1), roster TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, cents INTEGER NOT NULL CHECK(cents>=0));
        CREATE TABLE IF NOT EXISTS postings(nonce TEXT PRIMARY KEY, receipt TEXT NOT NULL, instruction TEXT NOT NULL, approvals TEXT NOT NULL);`);
      const policy = JSON.stringify(
        profile === "commercial" ? this.#roster : [profile, this.#roster],
      );
      this.#db
        .prepare("INSERT INTO policy VALUES (1, ?) ON CONFLICT(id) DO NOTHING")
        .run(policy);
      if (
        this.#db.prepare("SELECT roster FROM policy WHERE id=1").get()
          ?.roster !== policy
      )
        throw new Error("Committee enrollment mismatch");
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }
  /** Trusted setup operation for new local accounts. */
  openAccount(id: string, cents: number): void {
    if (!id || !Number.isSafeInteger(cents) || cents < 0)
      throw new Error("Invalid opening balance");
    this.#db.prepare("INSERT INTO accounts VALUES (?,?)").run(id, cents);
  }
  balance(id: string): number {
    const account = this.#db
      .prepare("SELECT cents FROM accounts WHERE id=?")
      .get(id);
    if (!account) throw new Error("Unknown settlement account");
    return Number(account.cents);
  }
  settle(order: PaymentOrder, approvals: readonly Approval[]): string {
    const config = paymentProfile(this.profile);
    const bytes = paymentOrderBytes(order, this.profile);
    const receipt = createHash(config.digest).update(bytes).digest("hex");
    if (approvals.length !== 3) throw new Error("Three approvals required");
    for (const member of this.#roster) {
      const approval = approvals.find((a) => a.officer === member.id);
      if (
        !approval ||
        !this.#dsa.verify(
          bytes,
          Buffer.from(approval.signature, "base64"),
          Buffer.from(member.publicKey, "base64"),
          config.signature,
        )
      )
        throw new Error("Officer approval refused");
    }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.#db
        .prepare("SELECT receipt FROM postings WHERE nonce=?")
        .get(order.nonce);
      if (prior && prior.receipt !== receipt)
        throw new Error("Nonce already used");
      if (!prior) {
        if (this.now() >= order.expiresAt) throw new Error("Expired payment");
        if (
          !Number.isSafeInteger(this.balance(order.beneficiary) + order.cents)
        )
          throw new Error("Balance outside supported range");
        if (this.balance(order.source) < order.cents)
          throw new Error("Insufficient funds");
        const update = this.#db.prepare(
          "UPDATE accounts SET cents=cents+? WHERE id=?",
        );
        update.run(-order.cents, order.source);
        update.run(order.cents, order.beneficiary);
        this.#db
          .prepare("INSERT INTO postings VALUES (?,?,?,?)")
          .run(
            order.nonce,
            receipt,
            bytes.toString(),
            JSON.stringify(approvals),
          );
      }
      this.#db.exec("COMMIT");
      return receipt;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
  close(): void {
    this.#db.close();
  }
}
