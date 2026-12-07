import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import assert from "node:assert/strict";
import type {
  BankKey,
  Approval,
  Officer,
  PaymentOrder,
  CnsaPaymentEnvelope,
} from "../../modules/mpc/src/index";
/**
 * Domain-specific salt for HKDF key derivation in quantum-safe payments.
 * Per RFC 5869, salt provides additional entropy for the extraction step.
 * Using SHA-256 of domain string ensures cryptographic binding to this context.
 */
const HKDF_SALT = createHash("sha256")
  .update("enterprise-blockchain:quantum-safe-payment-v1:salt")
  .digest();
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const sdkName = "@psavelis/enterprise-blockchain/mpc";
const sdk: typeof import("../../modules/mpc/src/index") =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(sdkName)) as typeof import("../../modules/mpc/src/index"))
    : await import("../../modules/mpc/src/index");
const {
  BankKeyDirectory,
  SoftwareBankKeyProvider,
  encodeBankKeyRecord,
  encapsulateForBank,
  CommitteeLedger,
  MlDsaSigner,
  KyberKem,
  openCnsaPayment,
  sealCnsaPayment,
  paymentProfile,
} = sdk;
const args = process.argv.slice(2);
if (
  args.length > 1 ||
  (args.length === 1 && !args[0]?.startsWith("--profile="))
)
  throw new Error("Pass --profile=commercial or --profile=cnsa-2.0");
const profile = paymentProfile(
  args[0]?.slice("--profile=".length) ?? process.env.PAYMENT_PROFILE,
);
const strict = profile.name === "cnsa-2.0";
const started = performance.now();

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
      ...(strict
        ? [
            "bank-instruction/v2",
            profile.name,
            profile.signature,
            profile.encapsulation,
            profile.cipher,
            profile.digest,
          ]
        : ["bank-instruction/v1"]),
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
  channel: strict
    ? "ml-dsa-87 + ml-kem-1024"
    : "ml-dsa-65 + hybrid-x25519-ml-kem-768",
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
const registrar = dsaSigner.generateKeyPair(profile.signature);
// Keep the synthetic directory on one clock while the demo checks envelope validation.
const enrollmentTime = Date.now();
const enrollmentClock = () => enrollmentTime;
const directory = new BankKeyDirectory(
  registrar.publicKey,
  enrollmentClock,
  profile.name,
);
const sender = new SoftwareBankKeyProvider(
  INSTRUCTION.originatingBank.bic,
  directory,
);
const receiver = new SoftwareBankKeyProvider(
  INSTRUCTION.receivingBank.bic,
  directory,
);
function publish(
  key: BankKey,
  revision: number,
  revoked = false,
  target = directory,
) {
  const record = {
    ...key,
    revision,
    validFrom: enrollmentTime - 1000,
    validUntil: enrollmentTime + 300000,
    revoked,
  };
  const signature = dsaSigner.sign(
    encodeBankKeyRecord(record),
    registrar.secretKey,
    profile.signature,
  ).signature;
  target.publish(record, signature);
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

function receiveCommercial(): SettlementInstruction {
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
  const packedBytes = Buffer.byteLength(
    JSON.stringify({
      handle: envelope.handle,
      ephemeral: envelope.x25519EphemeralPublicKeyDer.toString("base64"),
      kemCiphertext: Buffer.from(envelope.kyberCiphertext).toString("base64"),
      ...encrypted,
    }),
  );
  console.log(
    "Commercial envelope verified. Envelope JSON bytes:",
    packedBytes,
  );
  return received.instruction;
}

function receiveStrict(): SettlementInstruction {
  const route = {
    sender: INSTRUCTION.originatingBank.bic,
    recipient: INSTRUCTION.receivingBank.bic,
    reference: INSTRUCTION.instructionId,
  };
  const sealed = sealCnsaPayment(directory, sender, route, instructionBytes);
  const wire = JSON.stringify(sealed);
  const envelope = JSON.parse(wire) as CnsaPaymentEnvelope;
  const wrong = new KyberKem().generateKeyPair("ml-kem-1024");
  const wrongDirectory = new BankKeyDirectory(
    registrar.publicKey,
    enrollmentClock,
    profile.name,
  );
  publish(signing, 1, false, wrongDirectory);
  publish(
    {
      ...decryption,
      publicKey: Buffer.from(wrong.publicKey).toString("base64"),
    },
    1,
    false,
    wrongDirectory,
  );
  const wrongRecipient = sealCnsaPayment(
    wrongDirectory,
    sender,
    route,
    instructionBytes,
  );
  assert.throws(
    () => openCnsaPayment(directory, receiver, route, wrongRecipient),
    /authentication failed/,
  );

  const weak = dsaSigner.generateKeyPair("ml-dsa-65");
  assert.throws(
    () =>
      publish(
        {
          ...signing,
          subject: "WEAKBANK",
          algorithm: "ML-DSA-65",
          publicKey: Buffer.from(weak.publicKey).toString("base64"),
        },
        1,
      ),
    /Invalid algorithm/,
  );
  const wrongSigner = dsaSigner.generateKeyPair("ml-dsa-87");
  publish(
    {
      ...signing,
      publicKey: Buffer.from(wrongSigner.publicKey).toString("base64"),
    },
    2,
    false,
    wrongDirectory,
  );
  assert.throws(
    () => sealCnsaPayment(wrongDirectory, sender, route, instructionBytes),
    /signing key mismatch/,
  );

  const downgraded = { ...envelope, profile: "commercial", version: 1 };
  assert.throws(
    () =>
      openCnsaPayment(
        directory,
        receiver,
        route,
        downgraded as unknown as CnsaPaymentEnvelope,
      ),
    /profile mismatch/,
  );
  const weakerKem = new KyberKem().generateKeyPair("ml-kem-768");
  const weakCiphertext = new KyberKem().encapsulate(
    weakerKem.publicKey,
    "ml-kem-768",
  ).ciphertext;
  assert.throws(
    () =>
      openCnsaPayment(directory, receiver, route, {
        ...envelope,
        kemCiphertext: Buffer.from(weakCiphertext).toString("base64"),
      }),
    /encoding/,
  );
  assert.throws(
    () =>
      openCnsaPayment(
        directory,
        receiver,
        {
          ...route,
          reference: "OTHER",
        },
        envelope,
      ),
    /route or profile mismatch/,
  );
  const opened = openCnsaPayment(directory, receiver, route, envelope);
  assert.deepEqual(opened, instructionBytes);
  console.log(
    "CNSA payment envelope verified. Envelope JSON bytes:",
    Buffer.byteLength(wire),
  );
  console.log(
    "Mismatched keys, weaker parameters, wrong reference and downgrade refused before posting",
  );
  return INSTRUCTION;
}

const receivedInstruction = strict ? receiveStrict() : receiveCommercial();

// Local harness: each officer CLI owns a distinct private credential. Only its public output reaches the ledger.
const work = mkdtempSync(join(tmpdir(), "payment-officers-"));
const cli = fileURLToPath(new URL("./officer.ts", import.meta.url));
const officer = (op: string, id: string, order?: PaymentOrder): string =>
  execFileSync(
    process.execPath,
    [
      ...(process.env.PAYMENT_PACKED_SDK === "1" ? [] : ["--import", "tsx"]),
      cli,
      op,
      id,
      join(work, id),
      profile.name,
    ],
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
    instructionHash: createHash(profile.digest)
      .update(encodeInstruction(receivedInstruction))
      .digest("hex"),
    source: receivedInstruction.originatingBank.bic,
    beneficiary: receivedInstruction.beneficiaryAccount,
    currency: "EUR",
    cents: receivedInstruction.notionalEur * 100,
    nonce: receivedInstruction.nonce,
    expiresAt: receivedInstruction.expiresAt,
  };
  const database = join(work, "ledger.sqlite");
  const ledger = new CommitteeLedger(database, roster, Date.now, profile.name);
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
    if (strict) {
      const weak = dsaSigner.generateKeyPair("ml-dsa-65");
      const wrong = dsaSigner.sign(
        sdk.paymentOrderBytes(order, profile.name),
        weak.secretKey,
        "ml-dsa-65",
      );
      assert.throws(
        () =>
          ledger.settle(order, [
            ...approvals.slice(0, 2),
            {
              officer: approvals[2]!.officer,
              signature: Buffer.from(wrong.signature).toString("base64"),
            },
          ]),
        /approval refused/,
      );
      assert.equal(ledger.balance(order.beneficiary), 0);
    }
    const receipt = ledger.settle(order, approvals);
    assert.equal(ledger.settle(order, approvals), receipt);
    const reopened = new CommitteeLedger(
      database,
      roster,
      Date.now,
      profile.name,
    );
    try {
      assert.equal(reopened.settle(order, approvals), receipt);
    } finally {
      reopened.close();
    }
    assert.equal(receipt.length, strict ? 96 : 64);
    console.log(
      `Profile ${profile.name}. Runtime ${Math.round(performance.now() - started)} ms, RSS ${Math.round(process.memoryUsage.rss() / 1024 / 1024)} MiB`,
    );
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
