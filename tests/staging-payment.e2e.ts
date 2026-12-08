import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  createHash,
  createSecretKey,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:tls";
import type { AddressInfo } from "node:net";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import {
  archiveCnsaPayment,
  createStagingBackup,
  readStagingRecoveryStateSha384,
  restoreStagingBackup,
  readCnsaPaymentArchive,
  rekeyCnsaPaymentArchive,
  createStagingEnvelope,
  ManagedBankProvider,
  ManagedCustodyError,
  receiveStagingEnvelope,
  signStagingApproval,
  StagingStore,
  verifyStagingReceipt,
} from "./fixtures/staging-fixture-sdk.js";
import { runStagingPayment } from "../examples/quantum-safe-payment/staging.js";
import type { StrictPaymentHop as PaymentHop } from "../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js";
const run = promisify(execFile);

function custodyFailure(
  code: InstanceType<typeof ManagedCustodyError>["code"],
) {
  return (error: unknown) => {
    assert.ok(error instanceof ManagedCustodyError);
    assert.equal(error.code, code);
    assert.equal(
      error.message,
      `Managed custody unavailable or invalid result (${code})`,
    );
    assert.equal("cause" in error, false);
    return true;
  };
}

type PaymentHops = Record<
  "sender" | "ingressInbound" | "ingressOutbound" | "receiver",
  PaymentHop
>;

async function createHops(directory: string) {
  const fixture = (await import(
    new URL(
      "../examples/hybrid-kem-settlement/test-payment-hops.mjs",
      import.meta.url,
    ).href
  )) as {
    createTestPaymentHops: (directory: string) => PaymentHops & {
      openssl(...args: string[]): string;
      renewLeaves(): PaymentHops;
      revokeOriginalLeaves(): void;
    };
  };
  return fixture.createTestPaymentHops(directory);
}

function approveCrl(hop: PaymentHop, approval: string, minimum?: string) {
  return run(process.execPath, [
    fileURLToPath(
      new URL("../scripts/approve-payment-crl.mjs", import.meta.url),
    ),
    hop.crlFile,
    hop.caFile,
    hop.certFile,
    approval,
    ...(minimum === undefined ? [] : ["--initialize", minimum]),
  ]);
}

function submitPayment(config: string, request: string) {
  return run(process.execPath, [
    "--import",
    process.env.PAYMENT_TEST_TSX ?? "tsx",
    process.env.PAYMENT_TEST_ENTRY ?? "examples/quantum-safe-payment/index.ts",
    "--profile=cnsa-2.0",
    "--staging",
    "sender",
    config,
    request,
  ]);
}
test("receiver handoff refuses an unadmitted or superseded writer", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pay-fence-"));
  const fx = await testCustody(directory);
  try {
    const registrar = readFileSync(join(directory, "registrar.pub"));
    const unadmitted = new StagingStore(fx.file, registrar);
    try {
      const approvals = fx.officers.map((subject) =>
        signStagingApproval(fx.store, fx.provider(subject), fx.instruction),
      );
      const envelope = createStagingEnvelope(fx.store, fx.provider("sender"), {
        instruction: fx.instruction,
        approvals,
      });
      assert.throws(
        () =>
          receiveStagingEnvelope(
            unadmitted,
            fx.provider("receiver"),
            "sender",
            envelope,
          ),
        /Receiver writer admission required/,
      );
      const approved = fx.receiverAdmission();
      const priorToken = fx.writerFence;
      assert.throws(
        () =>
          unadmitted.activateReceiver({
            ...approved,
            stateSha384: "0".repeat(96),
          }),
        /differs from the approved settlement state/,
      );

      const oldWriter = fx.store;
      const receiver = fx.provider("receiver");
      // Cut over while the already-admitted old receiver waits for custody.
      const cutoverProvider = {
        subject: receiver.subject,
        profile: receiver.profile,
        sign: receiver.sign.bind(receiver),
        decapsulateCnsaPayment(handle: string, ciphertext: Uint8Array) {
          unadmitted.activateReceiver(approved);
          return receiver.decapsulateCnsaPayment(handle, ciphertext);
        },
      };
      assert.throws(
        () =>
          receiveStagingEnvelope(
            oldWriter,
            cutoverProvider,
            "sender",
            envelope,
          ),
        /Receiver writer was superseded/,
      );
      assert.equal(unadmitted.balance("eur-clearing"), 0);
      assert.throws(
        () => oldWriter.attachReceiver(priorToken),
        /Receiver writer was superseded/,
      );
      assert.throws(
        () =>
          oldWriter.activateReceiver({
            ...approved,
            generation: approved.generation - 1,
          }),
        /generation must advance/,
      );
      assert.throws(
        () => receiveStagingEnvelope(oldWriter, receiver, "sender", envelope),
        /Receiver writer was superseded/,
      );
      const receipt = receiveStagingEnvelope(
        unadmitted,
        receiver,
        "sender",
        envelope,
      );
      assert.equal(
        receiveStagingEnvelope(unadmitted, receiver, "sender", envelope)
          .receipt,
        receipt.receipt,
      );
      assert.equal(unadmitted.balance("eur-clearing"), fx.instruction.cents);
    } finally {
      unadmitted.close();
    }
  } finally {
    fx.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the SDK reports safe custody diagnostics and refuses unverifiable results before settlement", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pay-attest-"));
  const fx = await testCustody(directory);
  try {
    const risk = fx.provider("risk");
    const approve = () => signStagingApproval(fx.store, risk, fx.instruction);
    assert.equal(approve().subject, "risk");
    for (const [fault, code] of [
      ["missing", "CUSTODY_ATTESTATION"],
      ["revision", "CUSTODY_ATTESTATION"],
      ["replay", "CUSTODY_ATTESTATION"],
      ["malformed", "CUSTODY_RESPONSE"],
      ["empty-signature", "CUSTODY_RESPONSE"],
      ["rejected", "CUSTODY_AGENT"],
    ] as const) {
      await fx.fault("risk", fault);
      assert.throws(approve, custodyFailure(code), fault);
    }
    await fx.fault("risk");
    const trust = fx.custodyTrust("risk");
    const missingSocket = new ManagedBankProvider(
      "risk",
      join(directory, "unavailable.sock"),
      () => fx.store.directory(),
      trust,
    );
    assert.throws(
      () => signStagingApproval(fx.store, missingSocket, fx.instruction),
      custodyFailure("CUSTODY_SOCKET"),
    );
    const sameKey = new ManagedBankProvider(
      "risk",
      join(directory, "risk.sock"),
      () => fx.store.directory(),
      { ...trust, publicKey: Buffer.from(fx.key("risk").publicKey, "base64") },
    );
    assert.throws(
      () => signStagingApproval(fx.store, sameKey, fx.instruction),
      /Custody attestation requires a separate key/,
    );
    for (const wrong of [
      { ...trust, firmware: "unapproved-firmware" },
      { ...trust, deviceId: "unapproved-device" },
      { ...trust, publicKey: fx.custodyTrust("audit").publicKey },
    ]) {
      const officer = new ManagedBankProvider(
        "risk",
        join(directory, "risk.sock"),
        () => fx.store.directory(),
        wrong,
      );
      assert.throws(
        () => signStagingApproval(fx.store, officer, fx.instruction),
        /Custody authority differs from the signed officer roster/,
      );
    }

    const approvals = fx.officers.map((subject) =>
      signStagingApproval(fx.store, fx.provider(subject), fx.instruction),
    );
    const sender = fx.provider("sender");
    const seal = () =>
      createStagingEnvelope(fx.store, sender, {
        instruction: fx.instruction,
        approvals,
      });
    await fx.fault("sender", "empty-signature", "instruction-signing");
    assert.throws(seal, custodyFailure("CUSTODY_RESPONSE"));
    await fx.fault("sender");
    const envelope = seal();

    const receiver = fx.provider("receiver");
    const receive = () =>
      receiveStagingEnvelope(fx.store, receiver, "sender", envelope);
    await fx.fault("receiver", "result");
    assert.throws(receive, custodyFailure("CUSTODY_ATTESTATION"));
    assert.equal(fx.store.balance("eur-clearing"), 0);
    await fx.fault("receiver", "empty-signature", "settlement-receipt");
    assert.throws(receive, custodyFailure("CUSTODY_RESPONSE"));
    assert.equal(fx.store.balance("eur-clearing"), 0);
    t.diagnostic("Custody signing results require the current enrolled key");

    await fx.fault("receiver");
    const original = receive();
    assert.equal(fx.store.balance("eur-clearing"), fx.instruction.cents);
    assert.equal(receive().receipt, original.receipt);
  } finally {
    fx.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("strict settlement verifies every officer's enrolled custody receipt through roster migration and attestation key rotation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pay-quorum-"));
  const fx = await testCustody(dir, true);
  try {
    const { instruction } = fx;
    const sender = fx.provider("sender");
    const receiver = fx.provider("receiver");
    const approve = (subject: string) =>
      signStagingApproval(fx.store, fx.provider(subject), instruction);
    assert.equal(fx.store.policy().revision, 1);
    assert.throws(
      () => approve("risk"),
      /registrar-enrolled custody authority/,
    );
    assert.throws(
      () =>
        fx.rotate(fx.officers, 2, (subject) => ({
          ...fx.officerCustody(subject),
          publicKey: fx.officerCustody("risk").publicKey,
        })),
      /Independent officer signing and attestation keys required/,
    );
    fx.rotate(fx.officers, 2);
    const oldApprovals = fx.officers.map(approve);
    const receive = (approvals: readonly unknown[]) =>
      receiveStagingEnvelope(
        fx.store,
        receiver,
        "sender",
        createStagingEnvelope(fx.store, sender, {
          instruction,
          approvals: approvals as Parameters<
            typeof createStagingEnvelope
          >[2]["approvals"],
        }),
      );
    const [first, ...remaining] = oldApprovals;
    assert.throws(
      () => receive([{ ...first, custodyReceipt: undefined }, ...remaining]),
      /Officer approval refused/,
    );
    assert.throws(
      () =>
        receive([
          { ...first, custodyReceipt: remaining[0]!.custodyReceipt },
          ...remaining,
        ]),
      /Officer approval refused/,
    );
    assert.equal(fx.store.balance(instruction.beneficiary), 0);

    const registrar = readFileSync(join(dir, "registrar.pub"));
    const previousSnapshot = join(dir, "before-attestation-rotation.sqlite");
    const previousDigest = await createStagingBackup(
      fx.file,
      previousSnapshot,
      registrar,
    );
    const previousTrust = fx.officerCustody("risk");
    await fx.rotateAttestation("risk");
    assert.notEqual(
      fx.officerCustody("risk").publicKey,
      previousTrust.publicKey,
    );
    assert.throws(
      () => approve("risk"),
      /Custody authority differs from the signed officer roster/,
    );
    fx.rotate(fx.officers, 3);
    const approvedState = readStagingRecoveryStateSha384(fx.file, registrar);
    const restored = join(dir, "current-custody-roster.sqlite");
    await assert.rejects(
      restoreStagingBackup(
        previousSnapshot,
        restored,
        registrar,
        previousDigest,
        approvedState,
      ),
      /approved settlement state/,
    );
    const currentSnapshot = join(dir, "after-attestation-rotation.sqlite");
    const currentDigest = await createStagingBackup(
      fx.file,
      currentSnapshot,
      registrar,
    );
    await restoreStagingBackup(
      currentSnapshot,
      restored,
      registrar,
      currentDigest,
      approvedState,
    );
    fx.restart(restored);
    assert.equal(
      fx.store.policy().officers[0]?.custody?.publicKey,
      fx.officerCustody("risk").publicKey,
    );
    assert.throws(() => receive(oldApprovals), /Officer approval refused/);
    assert.equal(fx.store.balance(instruction.beneficiary), 0);
    const fresh = fx.officers.map(approve);
    const posted = receive(fresh);
    assert.equal(receive(fresh).receipt, posted.receipt);
    assert.equal(fx.store.balance(instruction.beneficiary), instruction.cents);
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the SDK authenticates the receiving bank's settlement receipt and preserves exactly-once credit through receipt key rotation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pay-receipt-"));
  const fx = await testCustody(directory);
  try {
    const instruction = fx.instruction;
    const approvals = fx.officers.map((subject) =>
      signStagingApproval(fx.store, fx.provider(subject), instruction),
    );
    const envelope = createStagingEnvelope(fx.store, fx.provider("sender"), {
      instruction,
      approvals,
    });
    const receiver = fx.provider("receiver");
    const receive = () =>
      receiveStagingEnvelope(fx.store, receiver, "sender", envelope);

    for (const [fault, code] of [
      ["missing", "CUSTODY_ATTESTATION"],
      ["timeout", "CUSTODY_TIMEOUT"],
    ] as const) {
      await fx.fault("receiver", fault, "settlement-receipt");
      assert.throws(receive, custodyFailure(code), fault);
      assert.equal(fx.store.balance("sender"), 100000);
      assert.equal(fx.store.balance(instruction.beneficiary), 0);
    }
    await fx.fault("receiver");

    const trusted = fx.store.directory();
    const proof = receive();
    assert.equal(
      verifyStagingReceipt(trusted, instruction, proof),
      proof.receipt,
    );
    for (const value of [
      null,
      { receipt: proof.receipt },
      { ...proof, signature: "" },
    ])
      assert.throws(
        () => verifyStagingReceipt(trusted, instruction, value),
        /mismatched settlement receipt/,
      );
    for (const value of [
      { ...proof, keyRevision: proof.keyRevision + 1 },
      {
        ...proof,
        signature:
          (proof.signature[0] === "A" ? "B" : "A") + proof.signature.slice(1),
      },
    ])
      assert.throws(
        () => verifyStagingReceipt(trusted, instruction, value),
        /Invalid settlement receipt signature/,
      );
    assert.throws(
      () =>
        verifyStagingReceipt(trusted, instruction, {
          ...proof,
          signingHandle: fx.key("sender").handle,
        }),
      /Key unavailable for subject and purpose/,
    );
    assert.throws(
      () =>
        verifyStagingReceipt(
          trusted,
          { ...instruction, beneficiary: "other-clearing" },
          proof,
        ),
      /mismatched settlement receipt/,
    );

    const successor = fx.key("receiver", 1, "settlement-receipt");
    fx.enroll(successor, 2);
    const rotated = fx.store.directory();
    assert.throws(
      () => verifyStagingReceipt(rotated, instruction, proof),
      /Key unavailable for subject and purpose/,
    );
    const retry = receive();
    assert.equal(retry.signingHandle, successor.handle);
    assert.equal(retry.keyRevision, 2);
    assert.equal(
      verifyStagingReceipt(rotated, instruction, retry),
      proof.receipt,
    );
    assert.equal(fx.store.balance("sender"), 100000 - instruction.cents);
    assert.equal(fx.store.balance(instruction.beneficiary), instruction.cents);
  } finally {
    fx.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("archived CNSA payment evidence survives live key rotation and enforces an independently approved retention deadline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-archive-"));
  const fx = await testCustody(dir);
  try {
    const { instruction } = fx;
    const sender = fx.provider("sender");
    const receiver = fx.provider("receiver");
    const expected = {
      sender: instruction.sender,
      recipient: instruction.recipient,
      reference: instruction.nonce,
    };
    const request = {
      instruction,
      approvals: fx.officers.map((subject) =>
        signStagingApproval(fx.store, fx.provider(subject), instruction),
      ),
    };
    const envelope = createStagingEnvelope(fx.store, sender, request);
    const wire = Buffer.from(JSON.stringify(envelope));
    const former = {
      id: "archive-eur-v1",
      key: createSecretKey(randomBytes(32)),
    };
    const current = {
      id: "archive-eur-v2",
      key: createSecretKey(randomBytes(32)),
    };
    const retainUntil = Date.now() + 60000;
    const sealed = archiveCnsaPayment(
      fx.store.directory(),
      receiver,
      expected,
      wire,
      former,
      retainUntil,
    );

    assert.equal(fx.store.balance(instruction.beneficiary), 0);
    const receipt = receiveStagingEnvelope(
      fx.store,
      receiver,
      instruction.sender,
      envelope,
    );
    const backup = join(dir, "approved-envelope.backup");
    writeFileSync(backup, sealed.archive, { mode: 0o600 });
    const retained = readFileSync(backup);
    assert.equal(retained.includes(wire), false);
    assert.equal(
      retained.includes(Buffer.from(JSON.stringify(request))),
      false,
    );

    fx.enroll(fx.key("receiver", 0, "envelope-decryption"), 2, true);
    fx.enroll(fx.key("receiver", 1, "envelope-decryption"), 3);
    assert.throws(
      () =>
        receiveStagingEnvelope(
          fx.store,
          receiver,
          instruction.sender,
          envelope,
        ),
      /Key unavailable for subject and purpose/,
    );
    assert.throws(
      () =>
        archiveCnsaPayment(
          fx.store.directory(),
          receiver,
          expected,
          wire,
          current,
          retainUntil,
        ),
      /Key unavailable for subject and purpose/,
    );

    const recovered = readCnsaPaymentArchive(retained, former, sealed.approval);
    assert.deepEqual(recovered.envelope, wire);
    assert.deepEqual(JSON.parse(recovered.instruction.toString()), request);
    assert.throws(
      () => readCnsaPaymentArchive(retained, current, sealed.approval),
      /key does not match the approval/,
    );
    assert.throws(
      () =>
        readCnsaPaymentArchive(
          retained,
          { id: former.id, key: current.key },
          sealed.approval,
        ),
      /archive authentication failed/,
    );
    assert.throws(
      () =>
        readCnsaPaymentArchive(retained, former, {
          ...sealed.approval,
          retainUntil: retainUntil + 1,
        }),
      /archive authentication failed/,
    );
    assert.throws(
      () =>
        readCnsaPaymentArchive(retained, former, {
          ...sealed.approval,
          sha384: "0".repeat(96),
        }),
      /digest differs from the approval/,
    );

    const retry = createStagingEnvelope(fx.store, sender, request);
    const retryWire = Buffer.from(JSON.stringify(retry));
    assert.equal(
      receiveStagingEnvelope(fx.store, receiver, instruction.sender, retry)
        .receipt,
      receipt.receipt,
    );
    const renewed = archiveCnsaPayment(
      fx.store.directory(),
      receiver,
      expected,
      retryWire,
      current,
      retainUntil + 1000,
    );
    assert.deepEqual(
      readCnsaPaymentArchive(renewed.archive, current, renewed.approval)
        .envelope,
      retryWire,
    );
    assert.equal(fx.store.balance(instruction.beneficiary), instruction.cents);
    assert.throws(
      () =>
        rekeyCnsaPaymentArchive(retained, former, sealed.approval, {
          id: current.id,
          key: former.key,
        }),
      /different secret key/,
    );
    const rekeyed = rekeyCnsaPaymentArchive(
      retained,
      former,
      sealed.approval,
      current,
    );
    assert.notDeepEqual(rekeyed.archive, retained);
    assert.equal(rekeyed.approval.retainUntil, retainUntil);
    assert.equal(rekeyed.approval.keyId, current.id);
    assert.deepEqual(
      readCnsaPaymentArchive(rekeyed.archive, current, rekeyed.approval),
      recovered,
    );
    assert.throws(
      () => readCnsaPaymentArchive(rekeyed.archive, current, sealed.approval),
      /key does not match the approval/,
    );
    t.mock.method(Date, "now", () => retainUntil);
    assert.throws(
      () => readCnsaPaymentArchive(retained, former, sealed.approval),
      /retention deadline has expired/,
    );
    assert.throws(
      () => readCnsaPaymentArchive(rekeyed.archive, current, rekeyed.approval),
      /retention deadline has expired/,
    );
    assert.throws(
      () =>
        archiveCnsaPayment(
          fx.store.directory(),
          receiver,
          expected,
          retryWire,
          current,
          retainUntil,
        ),
      /retention deadline has expired/,
    );
    assert.deepEqual(
      readCnsaPaymentArchive(renewed.archive, current, renewed.approval)
        .envelope,
      retryWire,
    );
  } finally {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("staging CLI credits eight authorized payments through the ingress and its separately trusted backend", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-load-"));
  const fx = await testCustody(dir);
  const services: Server[] = [];
  function json(name: string, value: unknown) {
    const path = join(dir, name + ".json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  try {
    const hops = await createHops(dir);
    const config = (subject: string) => ({
      subject,
      database: fx.file,
      registrarPublicKeyFile: join(dir, "registrar.pub"),
      custodySocket: join(dir, subject + ".sock"),
      custodyAttestation: fx.custodyConfig(subject),
    });
    const receiverAdmission = fx.receiverAdmission();
    await assert.rejects(
      runStagingPayment([
        "receiver",
        json("unapproved-receiving-state", {
          ...config("receiver"),
          inbound: hops.receiver,
          expectedSender: "sender",
          receiverAdmission: {
            ...receiverAdmission,
            stateSha384: "0".repeat(96),
          },
        }),
      ]),
      /Receiver database differs from the approved settlement state/,
    );
    const receiver = await runStagingPayment([
      "receiver",
      json("receiver", {
        ...config("receiver"),
        inbound: hops.receiver,
        expectedSender: "sender",
        receiverAdmission,
      }),
    ]);
    assert.ok(receiver);
    services.push(receiver);
    hops.ingressOutbound.port = (receiver.address() as AddressInfo).port;
    const proxy = await runStagingPayment([
      "ingress",
      json("ingress", {
        inbound: hops.ingressInbound,
        outbound: hops.ingressOutbound,
      }),
    ]);
    assert.ok(proxy);
    services.push(proxy);
    hops.sender.port = (proxy.address() as AddressInfo).port;
    const sender = json("sender", {
      ...config("sender"),
      outbound: hops.sender,
    });
    const count = 8,
      concurrency = 4,
      payloadBytes: number[] = [];
    const requests = Array.from({ length: count }, (_, i) => {
      const instruction = { ...fx.instruction, nonce: "load-" + i };
      return json("transfer-" + i, {
        instruction,
        approvals: fx.officers.map((s) =>
          signStagingApproval(fx.store, fx.provider(s), instruction),
        ),
      });
    });
    const warnings: string[] = [];
    const capture = t.mock.method(console, "warn", (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    await fx.fault("receiver", "rejected", "settlement-receipt");
    try {
      await assert.rejects(
        submitPayment(sender, requests[0]!),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.doesNotMatch(error.message, /CUSTODY_AGENT/);
          return true;
        },
      );
    } finally {
      capture.mock.restore();
      await fx.fault("receiver");
    }
    assert.deepEqual(
      warnings.filter((warning) => warning.includes("CUSTODY_AGENT")),
      ['{"event":"staging-custody-refused","code":"CUSTODY_AGENT"}'],
    );
    assert.equal(fx.store.balance("sender"), 100000);
    assert.equal(fx.store.balance("eur-clearing"), 0);
    t.diagnostic(
      "Receiver recorded a local custody code and refused before posting",
    );

    const start = performance.now();
    for (let i = 0; i < count; i += concurrency)
      await Promise.all(
        requests.slice(i, i + concurrency).map(async (request) => {
          const { stdout } = await submitPayment(sender, request);
          const events = stdout
            .trim()
            .split(/\r?\n/)
            .map(
              (s) =>
                JSON.parse(s) as {
                  event?: string;
                  bytes?: number;
                  receipt?: string;
                },
            );
          assert.match(events.at(-1)?.receipt ?? "", /^[0-9a-f]{96}$/);
          const size = events.find(
            (e) => e.event === "staging-envelope",
          )?.bytes;
          assert.ok(size);
          payloadBytes.push(size);
        }),
      );
    const runtimeMs = performance.now() - start;
    // Send a fresh, correctly approved payment through a proxy targeting the
    // wrong backend name. Retrying this as a previously posted nonce would not
    // demonstrate that the backend refused the first posting.
    const misrouted = await runStagingPayment([
      "ingress",
      json("wrong-ingress", {
        inbound: hops.ingressInbound,
        outbound: { ...hops.ingressOutbound, peerName: "other-bank.test" },
      }),
    ]);
    assert.ok(misrouted);
    services.push(misrouted);
    const badSender = json("wrong-sender", {
      ...config("sender"),
      outbound: {
        ...hops.sender,
        port: (misrouted.address() as AddressInfo).port,
      },
    });
    const freshInstruction = { ...fx.instruction, nonce: "backend-refusal" };
    const freshRequest = json("refused-transfer", {
      instruction: freshInstruction,
      approvals: fx.officers.map((s) =>
        signStagingApproval(fx.store, fx.provider(s), freshInstruction),
      ),
    });
    await assert.rejects(submitPayment(badSender, freshRequest));

    assert.equal(
      fx.store.balance("eur-clearing"),
      count * fx.instruction.cents,
    );
    assert.equal(fx.store.balance("other-clearing"), 0);
    assert.equal(
      fx.store.balance("sender"),
      100000 - count * fx.instruction.cents,
    );
    console.info(
      JSON.stringify({
        workload:
          "individually approved EUR payments, two TLS connections and Unix-socket bank custody per transfer",
        count,
        concurrency,
        runtimeMs,
        envelopesBytes: payloadBytes,
        beneficiary: "eur-clearing",
        creditedCents: fx.store.balance("eur-clearing"),
      }),
    );
  } finally {
    await Promise.all(
      services.map(
        (s) => new Promise<void>((resolve) => s.close(() => resolve())),
      ),
    );
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("strict payment TLS rotates both hops and rejects retired credentials without posting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-rollover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = await testCustody(dir);
  const servers: Server[] = [];
  let configCount = 0;
  let posted = 0;
  const events: PaymentTlsEvidence[] = [];
  const warnings: string[] = [];
  const warn = console.warn.bind(console);
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warn(...args);
    warnings.push(args.map(String).join(" "));
  });
  const info = console.info.bind(console);
  t.mock.method(console, "info", (...args: unknown[]) => {
    info(...args);
    if (
      typeof args[0] === "string" &&
      args[0].startsWith('{"event":"payment-tls",')
    )
      events.push(JSON.parse(args[0]) as PaymentTlsEvidence);
  });

  function json(value: unknown) {
    const file = join(dir, "rollover-" + ++configCount + ".json");
    writeFileSync(file, JSON.stringify(value));
    return file;
  }
  function payment(nonce: string) {
    const instruction = { ...fx.instruction, nonce };
    return json({
      instruction,
      approvals: fx.officers.map((subject) =>
        signStagingApproval(fx.store, fx.provider(subject), instruction),
      ),
    });
  }
  function credentials(subject: string) {
    return {
      subject,
      database: fx.file,
      registrarPublicKeyFile: join(dir, "registrar.pub"),
      custodySocket: join(dir, subject + ".sock"),
      custodyAttestation: fx.custodyConfig(subject),
    };
  }
  function port(server: Server) {
    return (server.address() as AddressInfo).port;
  }
  async function track(role: "receiver" | "ingress", config: unknown) {
    const server = await runStagingPayment([role, json(config)]);
    assert.ok(server);
    servers.push(server);
    return server;
  }
  function backend(inbound: PaymentHop) {
    return track("receiver", {
      ...credentials("receiver"),
      expectedSender: "sender",
      receiverAdmission: fx.receiverAdmission(),
      inbound,
    });
  }
  function ingress(
    inbound: PaymentHop,
    outbound: PaymentHop,
    receiver: Server,
  ) {
    return track("ingress", {
      inbound,
      outbound: { ...outbound, port: port(receiver) },
    });
  }
  async function route(hops: PaymentHops) {
    const receiver = await backend(hops.receiver);
    const proxy = await ingress(
      hops.ingressInbound,
      hops.ingressOutbound,
      receiver,
    );
    return { receiver, proxy };
  }
  async function drain() {
    // The ingress closes first, so no new submissions reach the receiver.
    for (const server of servers.splice(0).reverse()) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      assert.equal(server.listening, false);
    }
  }
  function submit(hop: PaymentHop, proxy: Server, request: string) {
    return submitPayment(
      json({
        ...credentials("sender"),
        outbound: { ...hop, port: port(proxy) },
      }),
      request,
    );
  }
  function balances() {
    assert.equal(
      fx.store.balance("eur-clearing"),
      posted * fx.instruction.cents,
    );
    assert.equal(
      fx.store.balance("sender"),
      100000 - posted * fx.instruction.cents,
    );
    assert.equal(fx.store.balance("other-clearing"), 0);
  }
  async function denied(
    label: string,
    sender: PaymentHop,
    proxy: Server,
    reason?: RegExp,
  ) {
    const from = warnings.length;
    await assert.rejects(submit(sender, proxy, payment("refused-" + label)));
    if (reason) assert.match(warnings.slice(from).join("\n"), reason);
    balances();
    t.diagnostic("rollover refusal before posting: " + label);
  }
  async function admitted(
    phase: string,
    hops: PaymentHops,
    proxy: Server,
    request: string,
  ) {
    events.length = 0;
    const { stdout } = await submit(hops.sender, proxy, request);
    const client = stdout
      .trim()
      .split(/\r?\n/)
      .map(
        (line) => JSON.parse(line) as PaymentTlsEvidence & { receipt?: string },
      );
    const firstHop = client.find((event) => event.event === "payment-tls");
    assert.ok(firstHop);
    const expected = [
      [hops.sender, hops.ingressInbound, "sslserver"],
      [hops.ingressInbound, hops.sender, "sslclient"],
      [hops.ingressOutbound, hops.receiver, "sslserver"],
      [hops.receiver, hops.ingressOutbound, "sslclient"],
    ] as const;
    assert.equal(events.length, 3);
    for (const [local, peer, purpose] of expected) {
      const localSha384 = certificateDigest(local.certFile);
      const event: PaymentTlsEvidence | undefined = [firstHop, ...events].find(
        (entry) => entry.localSha384 === localSha384,
      );
      assert.ok(event, "missing authenticated endpoint " + local.certFile);
      assert.equal(event.peerSha384, certificateDigest(peer.certFile));
      assert.equal(event.anchorSha384, certificateDigest(local.caFile));
      assert.equal(event.crlSha384, sha384(readFileSync(local.crlFile)));
      assert.equal(event.purpose, purpose);
      assert.equal(event.status, "current-signed-crl");
    }
    t.diagnostic(
      JSON.stringify({
        event: "payment-tls-rollover",
        phase,
        endpoints: [firstHop, ...events].map(
          ({ purpose, localSha384, peerSha384, anchorSha384, crlSha384 }) => ({
            purpose,
            localSha384,
            peerSha384,
            anchorSha384,
            crlSha384,
          }),
        ),
      }),
    );
    const receipt = client.at(-1)?.receipt;
    assert.ok(receipt);
    assert.match(receipt, /^[a-f0-9]{96}$/);
    return receipt;
  }

  try {
    const current = join(dir, "initial-pki");
    const replacement = join(dir, "replacement-pki");
    mkdirSync(current);
    mkdirSync(replacement);
    const original = await createHops(current);
    const oldEdgeStatus = readFileSync(original.ingressInbound.crlFile);
    const oldBackendStatus = readFileSync(original.receiver.crlFile);
    const alternate = await createHops(replacement);
    const before = await route(original);
    const existing = payment("before-rollover");
    const receipt = await admitted("initial", original, before.proxy, existing);
    posted++;
    balances();

    const originalEdge = join(current, "prior-edge.pem");
    copyFileSync(original.sender.caFile, originalEdge);
    copyFileSync(alternate.sender.caFile, original.sender.caFile + ".next");
    renameSync(original.sender.caFile + ".next", original.sender.caFile);
    await denied(
      "live-trust-anchor-replacement",
      { ...original.sender, caFile: originalEdge },
      before.proxy,
    );
    await drain();
    renameSync(originalEdge, original.sender.caFile);

    const renewed = original.renewLeaves();
    original.revokeOriginalLeaves();
    const leafRotation = await route(renewed);
    const leafOrder = payment("after-leaf-rollover");
    const leafReceipt = await admitted(
      "leaf",
      renewed,
      leafRotation.proxy,
      leafOrder,
    );
    posted++;
    balances();
    await denied("revoked-sender", original.sender, leafRotation.proxy);
    await denied(
      "revoked-ingress",
      renewed.sender,
      await ingress(
        original.ingressInbound,
        renewed.ingressOutbound,
        leafRotation.receiver,
      ),
    );
    await denied(
      "revoked-proxy",
      renewed.sender,
      await ingress(
        renewed.ingressInbound,
        original.ingressOutbound,
        leafRotation.receiver,
      ),
    );
    await denied(
      "revoked-receiver",
      renewed.sender,
      await ingress(
        renewed.ingressInbound,
        renewed.ingressOutbound,
        await backend(original.receiver),
      ),
    );
    await drain();

    const unapproved =
      /CRL does not match the independently approved SHA-384 digest/;
    function publishStatus(file: string, bytes: Buffer) {
      const next = file + ".next";
      writeFileSync(next, bytes, { flag: "wx", mode: 0o600 });
      renameSync(next, file);
    }
    // The client keeps its own current copy so the ingress must enforce its
    // independent approval even when its distribution file has changed.
    const edgeStatus = readFileSync(renewed.ingressInbound.crlFile);
    const senderStatus = join(dir, "sender-current.crl");
    publishStatus(senderStatus, edgeStatus);
    const retiredSender = { ...original.sender, crlFile: senderStatus };
    const edgeCheck = await route(renewed);
    publishStatus(renewed.ingressInbound.crlFile, oldEdgeStatus);
    await denied(
      "superseded-edge-status",
      retiredSender,
      edgeCheck.proxy,
      unapproved,
    );
    await drain();
    const edgeRestart = await route(renewed);
    await denied(
      "superseded-edge-status-after-restart",
      retiredSender,
      edgeRestart.proxy,
      unapproved,
    );
    publishStatus(renewed.ingressInbound.crlFile, edgeStatus);
    assert.equal(
      await admitted(
        "edge-status-recovered",
        renewed,
        edgeRestart.proxy,
        leafOrder,
      ),
      leafReceipt,
    );
    balances();
    await drain();

    const backendStatus = readFileSync(renewed.receiver.crlFile);
    const proxyStatus = join(dir, "proxy-current.crl");
    publishStatus(proxyStatus, backendStatus);
    const retiredProxy = { ...original.ingressOutbound, crlFile: proxyStatus };
    const backendCheck = await backend(renewed.receiver);
    const relayCheck = await ingress(
      renewed.ingressInbound,
      retiredProxy,
      backendCheck,
    );
    publishStatus(renewed.receiver.crlFile, oldBackendStatus);
    await denied(
      "superseded-backend-status",
      renewed.sender,
      relayCheck,
      unapproved,
    );
    await drain();
    const backendRestart = await backend(renewed.receiver);
    const relayRestart = await ingress(
      renewed.ingressInbound,
      retiredProxy,
      backendRestart,
    );
    await denied(
      "superseded-backend-status-after-restart",
      renewed.sender,
      relayRestart,
      unapproved,
    );
    publishStatus(renewed.receiver.crlFile, backendStatus);
    const relayRecovered = await ingress(
      renewed.ingressInbound,
      renewed.ingressOutbound,
      backendRestart,
    );
    assert.equal(
      await admitted(
        "backend-status-recovered",
        renewed,
        relayRecovered,
        leafOrder,
      ),
      leafReceipt,
    );
    balances();
    await drain();

    for (const [hop, peer] of [
      [alternate.sender, alternate.ingressInbound],
      [alternate.ingressOutbound, alternate.receiver],
    ] as const) {
      const file = hop.crlSha384File + ".json";
      await approveCrl(hop, file, "4096");
      hop.crlSha384File = peer.crlSha384File = file;
    }
    const issuerRotation = await route(alternate);
    const actualApproval = readFileSync(alternate.sender.crlSha384File);
    const senderApproval = join(dir, "sender-issuer-approval.json");
    publishStatus(senderApproval, actualApproval);
    const wrongIssuer = JSON.parse(actualApproval.toString("utf8")) as {
      issuerSha384: string;
    };
    wrongIssuer.issuerSha384 = "0".repeat(96);
    publishStatus(
      alternate.ingressInbound.crlSha384File,
      Buffer.from(JSON.stringify(wrongIssuer)),
    );
    await denied(
      "approval-record-wrong-issuer",
      { ...alternate.sender, crlSha384File: senderApproval },
      issuerRotation.proxy,
      unapproved,
    );
    publishStatus(alternate.ingressInbound.crlSha384File, actualApproval);
    await admitted(
      "issuer",
      alternate,
      issuerRotation.proxy,
      payment("after-issuer-rollover"),
    );
    posted++;
    balances();
    await denied("retired-edge-issuer", renewed.sender, issuerRotation.proxy);
    await denied(
      "retired-backend-issuer",
      alternate.sender,
      await ingress(
        alternate.ingressInbound,
        renewed.ingressOutbound,
        issuerRotation.receiver,
      ),
    );
    assert.equal(
      await admitted("replay", alternate, issuerRotation.proxy, existing),
      receipt,
    );
    balances();
    t.diagnostic(
      "leaf and direct-issuer rollover authenticated both TLS hops and preserved the original receipt",
    );
  } finally {
    try {
      await drain();
    } finally {
      fx.close();
    }
  }
});

interface PaymentTlsEvidence {
  event: string;
  localSha384?: string;
  peerSha384?: string;
  anchorSha384?: string;
  crlSha384?: string;
  purpose?: string;
  status?: string;
}

function sha384(contents: Buffer) {
  return createHash("sha384").update(contents).digest("hex");
}

function certificateDigest(file: string) {
  return sha384(new X509Certificate(readFileSync(file)).raw);
}

test("operator CRL approval advances the enrolled issuer and preserves state on refusal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-crl-approval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hops = await createHops(dir);
  const alternateDir = join(dir, "foreign");
  mkdirSync(alternateDir);
  const foreign = await createHops(alternateDir);
  const path = join(dir, "approved-status", "operator.json");
  const protectedOutput = () => readFileSync(path, "utf8");
  const archived = join(dir, "initial.crl");
  copyFileSync(hops.sender.crlFile, archived);

  await assert.rejects(
    approveCrl(hops.sender, path),
    /Initialize with an independently approved minimum/,
  );
  await assert.rejects(
    approveCrl(hops.sender, path, "4097"),
    /below the approved minimum/,
  );
  const initial = await approveCrl(hops.sender, path, "4096");
  const record = JSON.parse(initial.stdout) as {
    crlNumber: string;
    crlSha384: string;
  };
  assert.equal(record.crlNumber, "4096");
  assert.equal(record.crlSha384, sha384(readFileSync(archived)));
  assert.equal(protectedOutput(), initial.stdout);

  const renewed = hops.renewLeaves();
  hops.revokeOriginalLeaves();
  const advanced = await approveCrl(renewed.sender, path);
  const next = JSON.parse(advanced.stdout) as {
    crlNumber: string;
    crlSha384: string;
  };
  assert.equal(next.crlNumber, "4097");
  assert.equal(next.crlSha384, sha384(readFileSync(renewed.sender.crlFile)));
  assert.equal(protectedOutput(), advanced.stdout);
  assert.equal(
    (await approveCrl(renewed.sender, path)).stdout,
    advanced.stdout,
  );

  await assert.rejects(
    approveCrl({ ...renewed.sender, crlFile: archived }, path),
    /sequence went backwards/,
  );
  await assert.rejects(
    approveCrl(foreign.sender, path),
    /new approval path for a new issuer/,
  );
  await assert.rejects(
    approveCrl({ ...renewed.sender, crlFile: foreign.sender.crlFile }, path),
    /verification failed/,
  );

  const expired = join(dir, "expired.crl");
  hops.openssl(
    "ca",
    "-batch",
    "-config",
    "edge.cnf",
    "-gencrl",
    "-crl_lastupdate",
    "20000101000000Z",
    "-crl_nextupdate",
    "20010101000000Z",
    "-out",
    expired,
  );
  await assert.rejects(
    approveCrl({ ...renewed.sender, crlFile: expired }, path),
    /CRL has expired/,
  );

  mkdirSync(path + ".lock");
  await assert.rejects(approveCrl(renewed.sender, path), /EEXIST/);
  assert.equal(protectedOutput(), advanced.stdout);
  t.diagnostic(
    JSON.stringify({
      event: "operator-crl-approval",
      initial: record,
      advanced: next,
      refused: [
        "missing minimum",
        "below minimum",
        "rollback",
        "issuer change",
        "foreign status",
        "expired status",
        "publisher lock held",
      ],
    }),
  );
});
