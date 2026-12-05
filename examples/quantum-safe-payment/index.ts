import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import assert from "node:assert/strict";
import {
  BankKeyDirectory,
  SoftwareBankKeyProvider,
  encodeBankKeyRecord,
  encapsulateForBank,
  type BankKey,
} from "../../modules/mpc/src/index";

/**
 * Domain-specific salt for HKDF key derivation in quantum-safe payments.
 * Per RFC 5869, salt provides additional entropy for the extraction step.
 * Using SHA-256 of domain string ensures cryptographic binding to this context.
 */
const HKDF_SALT = createHash("sha256")
  .update("enterprise-blockchain:quantum-safe-payment-v1:salt")
  .digest();
import { MlDsaSigner } from "../../modules/mpc/src/dsa";
import {
  CommitteeLedger,
  type Approval,
  type Officer,
  type PaymentOrder,
} from "../../modules/mpc/src/index";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Settlement payload
// ---------------------------------------------------------------------------

interface SettlementInstruction {
  instructionId: string;
  originatingBank: { name: string; bic: string };
  receivingBank: { name: string; bic: string };
  currencyPair: string;
  notionalEur: number;
  fxRate: number;
  settlementDate: string;
  swiftRef: string;
  correspondentChain: string[];
  channel: string;
  timestamp: string;
  beneficiaryAccount: string;
  nonce: string;
  expiresAt: number;
}

// Versioned canonical bytes used for the bank signature and the committee proposal.
function encodeInstruction(i: SettlementInstruction): Buffer {
  return Buffer.from(
    JSON.stringify([
      "bank-instruction/v1",
      i.instructionId,
      i.originatingBank.name,
      i.originatingBank.bic,
      i.receivingBank.name,
      i.receivingBank.bic,
      i.beneficiaryAccount,
      i.currencyPair,
      i.notionalEur,
      i.fxRate,
      i.settlementDate,
      i.swiftRef,
      i.correspondentChain,
      i.channel,
      i.timestamp,
      i.nonce,
      i.expiresAt,
    ]),
  );
}

const INSTRUCTION_ID = "MGB-NPY-2026-03-20-QSAF-001";

const INSTRUCTION: SettlementInstruction = {
  instructionId: INSTRUCTION_ID,
  originatingBank: { name: "Leet Gaming Global Bank AG", bic: "MRGBDEFF" },
  receivingBank: { name: "Leet Gaming Settlement Corp", bic: "NOVAJPJT" },
  currencyPair: "EUR/JPY",
  notionalEur: 50_000_000,
  fxRate: 162.34,
  settlementDate: "2026-03-22",
  swiftRef: "MGB20260320EUR50M-QSAF",
  correspondentChain: [
    "MRGBDEFF (Leet Gaming, Frankfurt)",
    "DEUTDEDB (Deutsche Bank, Frankfurt — EUR leg)",
    "BOTKJPJT (MUFG Bank, Tokyo — JPY leg)",
    "NOVAJPJT (Leet Gaming SC, Tokyo)",
  ],
  channel: "ml-dsa-65 + hybrid-x25519-ml-kem-768",
  timestamp: new Date().toISOString(),
  beneficiaryAccount: "NOVA-EUR-CLEARING-001",
  nonce: randomBytes(16).toString("hex"),
  expiresAt: Date.now() + 300000,
};

// ---------------------------------------------------------------------------
// AES-256-GCM helpers
// ---------------------------------------------------------------------------

interface Encrypted {
  iv: string;
  tag: string;
  ciphertext: string;
}

function encrypt(key: Buffer, plaintext: string): Encrypted {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return {
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    ciphertext: body.toString("hex"),
  };
}

function tryDecrypt(
  key: Buffer,
  enc: Encrypted,
): { ok: true; plaintext: string } | { ok: false; error: string } {
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(enc.iv, "hex"),
    );
    decipher.setAuthTag(Buffer.from(enc.tag, "hex"));
    const pt =
      decipher.update(Buffer.from(enc.ciphertext, "hex")).toString("utf8") +
      decipher.final("utf8");
    return { ok: true, plaintext: pt };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Main demonstration
// ---------------------------------------------------------------------------

const dsaSigner = new MlDsaSigner();

// The ceremony operator holds the registrar key. Each participant gets one provider.
const registrar = dsaSigner.generateKeyPair("ml-dsa-65");
const directory = new BankKeyDirectory(registrar.publicKey);
const sender = new SoftwareBankKeyProvider(
  INSTRUCTION.originatingBank.bic,
  directory,
);
const receiver = new SoftwareBankKeyProvider(
  INSTRUCTION.receivingBank.bic,
  directory,
);
function publish(key: BankKey, revision: number, revoked = false) {
  const record = {
    ...key,
    revision,
    validFrom: Date.now() - 1000,
    validUntil: Date.now() + 300000,
    revoked,
  };
  const signature = dsaSigner.sign(
    encodeBankKeyRecord(record),
    registrar.secretKey,
    "ml-dsa-65",
  ).signature;
  directory.publish(record, signature);
}

const previous = sender.generate("instruction-signing");
publish(previous, 1);
publish(previous, 2, true);
const instructionBytes = encodeInstruction(INSTRUCTION);
assert.throws(
  () => sender.sign("instruction-signing", previous.handle, instructionBytes),
  /unavailable/,
);
const signing = sender.generate("instruction-signing");
publish(signing, 3);
const decryption = receiver.generate("envelope-decryption");
publish(decryption, 1);
assert.throws(
  () =>
    receiver.sign("instruction-signing", decryption.handle, instructionBytes),
  /unavailable/,
);
console.log(
  "Software bank directory: revoked and wrong-purpose handles refused",
);

const signature = sender.sign(
  "instruction-signing",
  signing.handle,
  instructionBytes,
);
const envelope = encapsulateForBank(directory, INSTRUCTION.receivingBank.bic);
const derive = (key: Buffer) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      key,
      HKDF_SALT,
      `quantum-safe-payment-v1:${INSTRUCTION_ID}`,
      32,
    ),
  );
const encrypted = encrypt(
  derive(envelope.combinedKey),
  JSON.stringify({
    instruction: INSTRUCTION,
    signingHandle: signing.handle,
    signature: Buffer.from(signature).toString("base64"),
  }),
);
const recovered = receiver.decapsulate(
  envelope.handle,
  envelope.x25519EphemeralPublicKeyDer,
  envelope.kyberCiphertext,
);
const plaintext = tryDecrypt(derive(recovered), encrypted);
assert(plaintext.ok, "Envelope authentication failed");
const received = JSON.parse(plaintext.plaintext) as {
  instruction: SettlementInstruction;
  signingHandle: string;
  signature: string;
};
const registeredSender = directory.resolve(
  INSTRUCTION.originatingBank.bic,
  "instruction-signing",
  received.signingHandle,
);
assert.equal(
  received.instruction.originatingBank.bic,
  registeredSender.subject,
);
assert.equal(received.instruction.receivingBank.bic, receiver.subject);
assert(
  dsaSigner.verify(
    encodeInstruction(received.instruction),
    Buffer.from(received.signature, "base64"),
    Buffer.from(registeredSender.publicKey, "base64"),
    "ml-dsa-65",
  ),
);
assert.deepEqual(received.instruction, INSTRUCTION);
console.log(
  "Receiver decrypted the envelope and verified the instruction under the rotated ML-DSA-65 key",
);

// Local harness: each officer CLI owns a distinct private credential. Only its public output reaches the ledger.
const work = mkdtempSync(join(tmpdir(), "payment-officers-"));
const cli = fileURLToPath(new URL("./officer.ts", import.meta.url));
const officer = (op: string, id: string, order?: PaymentOrder): string =>
  execFileSync(
    process.execPath,
    ["--import", "tsx", cli, op, id, join(work, id)],
    {
      input: order ? JSON.stringify(order) : "",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
try {
  const roster = ["head", "risk", "compliance"].map(
    (id) => JSON.parse(officer("issue", id)) as Officer,
  );
  const order: PaymentOrder = {
    instructionHash: createHash("sha256")
      .update(encodeInstruction(received.instruction))
      .digest("hex"),
    source: received.instruction.originatingBank.bic,
    beneficiary: received.instruction.beneficiaryAccount,
    currency: "EUR",
    cents: received.instruction.notionalEur * 100,
    nonce: received.instruction.nonce,
    expiresAt: received.instruction.expiresAt,
  };
  const ledger = new CommitteeLedger(join(work, "ledger.sqlite"), roster);
  try {
    ledger.openAccount(order.source, order.cents);
    ledger.openAccount(order.beneficiary, 0);
    const approvals = roster.map(
      (o) => JSON.parse(officer("approve", o.id, order)) as Approval,
    );
    assert.throws(
      () => ledger.settle(order, approvals.slice(0, 2)),
      /Three approvals/,
    );
    const other = { ...order, beneficiary: "OTHER-BENEFICIARY" };
    const mismatched = JSON.parse(
      officer("approve", roster[2]!.id, other),
    ) as Approval;
    assert.throws(
      () => ledger.settle(order, [...approvals.slice(0, 2), mismatched]),
      /approval refused/,
    );
    assert.equal(ledger.balance(order.beneficiary), 0);
    assert.equal(ledger.balance(order.source), order.cents);
    console.log(
      "Committee ledger refused two approvals and a mismatched beneficiary; balances unchanged",
    );
    const receipt = ledger.settle(order, approvals);
    assert.equal(ledger.settle(order, approvals), receipt);
    assert.equal(ledger.balance(order.beneficiary), order.cents);
    assert.equal(ledger.balance(order.source), 0);
    console.log(
      "Three enrolled officers approved. One posting, identical retry receipt:",
      receipt,
    );
  } finally {
    ledger.close();
  }
} finally {
  rmSync(work, { force: true, recursive: true });
}
