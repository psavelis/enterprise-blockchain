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
import { MPCEngine } from "../../modules/mpc/src/index";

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
const mpcEngine = new MPCEngine();
const section = (title: string) => console.log(`\n── ${title}`);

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
const instructionBytes = Buffer.from(JSON.stringify(INSTRUCTION));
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
    Buffer.from(JSON.stringify(received.instruction)),
    Buffer.from(received.signature, "base64"),
    Buffer.from(registeredSender.publicKey, "base64"),
    "ml-dsa-65",
  ),
);
assert.deepEqual(received.instruction, INSTRUCTION);
console.log(
  "Receiver decrypted the envelope and verified the instruction under the rotated ML-DSA-65 key",
);

section("Phase 4 — Settlement committee: 3-of-3 MPC authorization");

const OFFICERS = [
  { id: "officer-settlement-head", name: "Officer A (Settlement Head)" },
  { id: "officer-risk", name: "Officer B (Risk Officer)" },
  { id: "officer-compliance", name: "Officer C (Compliance Lead)" },
];

OFFICERS.forEach((o) =>
  mpcEngine.registerParty({
    id: o.id,
    name: o.name,
    endpoint: `https://lgsc.internal/${o.id}`,
  }),
);

// Authorization code: integer encoding of notional in JPY (truncated for demo)
const authorizationCode =
  Math.round(INSTRUCTION.notionalEur * INSTRUCTION.fxRate) % 2 ** 30;
console.log(
  `   authorization code (notional × rate mod 2³⁰): ${authorizationCode}`,
);

const shares = mpcEngine.splitSecret(
  authorizationCode,
  OFFICERS.map((o) => o.id),
);

shares.forEach((s, i) => {
  console.log(`   [${OFFICERS[i]!.name}] share ${s.shareIndex + 1}/3`);
});
console.log();

const computationId = `qsaf-settlement-${INSTRUCTION_ID}`;
shares.forEach((s) => mpcEngine.submitShare(computationId, s));

const computationResult = mpcEngine.compute(computationId, "sum");
const reconstituted =
  computationResult.op === "sum" ? computationResult.aggregate : null;

const authorized = reconstituted === authorizationCode;

console.log(
  `   reconstructed=${reconstituted}  original=${authorizationCode}  match=${authorized} ${authorized ? "✓" : "✗"}\n`,
);

if (authorized) {
  console.log("   ✓ Settlement authorized — 3/3 threshold met\n");
} else {
  console.error("   ✗ Authorization failed — threshold not met");
  process.exit(1);
}

//
