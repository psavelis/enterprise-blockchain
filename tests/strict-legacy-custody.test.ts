import assert from "node:assert/strict";
import test from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import type { Signer } from "ethers";

const packed = process.env.PAYMENT_PACKED_SDK === "1";
const hsmName = "@psavelis/enterprise-blockchain/hsm";
const p2mrName = "@psavelis/enterprise-blockchain/p2mr";
const {
  HsmClient,
  AsymmetricKeyService,
  SymmetricKeyService,
  EnvelopeEncryptionService,
  InMemoryAuditLog,
  InMemoryKeyStore,
} = packed
  ? ((await import(hsmName)) as typeof import("../modules/hsm/src/index.js"))
  : await import("../modules/hsm/src/index.js");
const {
  AttestationVerifier,
  attestationBytes,
  createHsmAttestedLeaf,
  hashPublicKey,
  interpretScript,
  validateScriptLeaf,
} = packed
  ? ((await import(p2mrName)) as typeof import("../modules/p2mr/src/index.js"))
  : await import("../modules/p2mr/src/index.js");
const mpcName = "@psavelis/enterprise-blockchain/mpc";
const {
  MlDsaSigner,
  createSigningCeremony,
  certifyDocument,
  verifyDocument,
  BankKeyDirectory,
  SoftwareBankKeyProvider,
  encodeBankKeyRecord,
  encapsulateForBank,
} = packed
  ? ((await import(mpcName)) as typeof import("../modules/mpc/src/index.js"))
  : await import("../modules/mpc/src/index.js");
const strictRefusal = /unavailable in the strict payment profile/;
const original = process.env.PAYMENT_PROFILE;

function restoreProfile(): void {
  if (original === undefined) delete process.env.PAYMENT_PROFILE;
  else process.env.PAYMENT_PROFILE = original;
}

test("the strict SDK refuses legacy HSM operations, including previously initialized services", async () => {
  process.env.PAYMENT_PROFILE = "commercial";
  try {
    const slot = { slotId: "fixture", label: "Synthetic HSM" };
    const facade = new HsmClient();
    facade.initialize(slot);
    facade.generateKeyPair("facade");
    const before = facade.getAuditLog().length;
    const store = new InMemoryKeyStore();
    const audit = new InMemoryAuditLog();
    const asymmetric = new AsymmetricKeyService(store, audit, slot.slotId);
    const symmetric = new SymmetricKeyService(store, audit);
    const envelope = new EnvelopeEncryptionService(symmetric, audit);
    asymmetric.generateKeyPair("disposable");
    symmetric.generateSymmetricKey("kek");
    const encrypted = envelope.encrypt("kek", "fixture payload");
    assert.equal(
      envelope.decrypt(encrypted.wrappedDek, encrypted.encryptedRecord),
      "fixture payload",
    );
    assert.equal(
      asymmetric.sign("disposable", "fixture").algorithm,
      "ecdsa-sha256",
    );

    const inRepo = packed
      ? undefined
      : await import("../modules/hsm/src/index.js");
    const simulator = inRepo && new inRepo.SimulatorCryptoAdapter();
    if (simulator) await simulator.initialize({ type: "simulator" });
    process.env.PAYMENT_PROFILE = "cnsa-2.0";

    for (const operation of [
      () => new HsmClient().initialize(slot),
      () => facade.sign("facade", "payment"),
      () => asymmetric.generateKeyPair("extra"),
      () => asymmetric.sign("disposable", "payment"),
      () => symmetric.generateSymmetricKey("extra"),
      () => symmetric.unwrapKey(encrypted.wrappedDek),
      () => envelope.encrypt("kek", "payment"),
      () => envelope.decrypt(encrypted.wrappedDek, encrypted.encryptedRecord),
      () => store.get("disposable"),
    ])
      assert.throws(operation, strictRefusal);
    assert.equal(facade.getAuditLog().length, before);

    if (simulator) {
      await assert.rejects(simulator.generateEcKeyPair("P-256"), strictRefusal);
      await simulator.finalize();
    }
    if (inRepo) {
      await assert.rejects(
        new inRepo.HsmClient().initializeAsync(slot),
        strictRefusal,
      );
      await assert.rejects(
        new inRepo.Pkcs11CryptoAdapter().initialize({
          type: "pkcs11",
          libraryPath: "/tmp/nonexistent-legacy-pkcs11",
          userPin: "fixture",
        }),
        strictRefusal,
      );
    }
    process.env.PAYMENT_PROFILE = "invalid-profile";
    assert.throws(
      () => new HsmClient().initialize(slot),
      /Unknown configured payment profile/,
    );
    process.env.PAYMENT_PROFILE = "commercial";
    assert.equal(facade.sign("facade", "fixture").algorithm, "ecdsa-sha256");
  } finally {
    restoreProfile();
  }
});

test("the strict SDK refuses legacy P2MR spending and device challenges", async (t) => {
  process.env.PAYMENT_PROFILE = "commercial";
  try {
    const device = ml_dsa65.keygen();
    const owner = ml_dsa65.keygen();
    const verifier = new AttestationVerifier(device.publicKey);
    const keyHash = hashPublicKey(owner.publicKey);
    const message = Buffer.from("synthetic P2MR spend");
    const challenge = verifier.issue("demo-slot", keyHash, message);
    const proof = JSON.stringify({
      nonce: challenge.nonce,
      signature: Buffer.from(
        ml_dsa65.sign(attestationBytes(challenge), device.secretKey),
      ).toString("hex"),
    });
    const options = {
      leaf: createHsmAttestedLeaf(keyHash, "demo-slot"),
      witness: {
        publicKeys: [owner.publicKey],
        signatures: [ml_dsa65.sign(message, owner.secretKey)],
        hsmAttestation: proof,
      },
      message,
      currentTime: challenge.issuedAt,
      attestationVerifier: verifier,
      settlement: true,
    };
    const providerRead = t.mock.fn(() =>
      Promise.reject(new Error("unexpected network read")),
    );
    const authorityPath = "../modules/protocols/besu/src/p2mr-authority.js";
    const authority = packed
      ? undefined
      : new (
          (await import(
            authorityPath
          )) as typeof import("../modules/protocols/besu/src/p2mr-authority.js")
        ).BesuSpendAuthority(
          { provider: { getBlock: providerRead } } as unknown as Signer,
          "0x0000000000000000000000000000000000000001",
        );
    process.env.PAYMENT_PROFILE = "cnsa-2.0";
    assert.equal(validateScriptLeaf(options.leaf).valid, true);
    assert.throws(() => interpretScript(options), strictRefusal);
    assert.throws(
      () => interpretScript({ ...options, settlement: false }),
      strictRefusal,
    );
    assert.throws(
      () => new AttestationVerifier(device.publicKey),
      strictRefusal,
    );
    assert.throws(
      () => verifier.issue("demo-slot", keyHash, message),
      strictRefusal,
    );
    assert.throws(
      () =>
        verifier.consume(
          proof,
          "demo-slot",
          keyHash,
          message,
          challenge.issuedAt,
        ),
      strictRefusal,
    );
    if (authority) {
      await assert.rejects(
        authority.authorize({} as never, "fixture"),
        strictRefusal,
      );
      assert.equal(providerRead.mock.callCount(), 0);
    }
    process.env.PAYMENT_PROFILE = "invalid-profile";
    assert.throws(
      () => interpretScript(options),
      /Unknown configured payment profile/,
    );
    process.env.PAYMENT_PROFILE = "commercial";
    assert.equal(interpretScript(options).valid, true);
    assert.equal(interpretScript(options).valid, false);
  } finally {
    restoreProfile();
  }
});

test("the strict SDK refuses software document key creation and recovery signing", async (t) => {
  process.env.PAYMENT_PROFILE = "commercial";
  try {
    const signer = new MlDsaSigner();
    const authority = signer.generateKeyPair("ml-dsa-65");
    const certify = t.mock.fn(
      (message: Uint8Array) =>
        signer.sign(message, authority.secretKey, "ml-dsa-65").signature,
    );
    const roster = ["officer-one", "officer-two", "officer-three"];
    const { record, shares } = await createSigningCeremony(roster, 2, certify);
    const trust = {
      ceremonyId: record.id,
      authorityPublicKey: authority.publicKey,
    };
    const document = Buffer.from("Synthetic recovery record");
    const approved = shares.slice(0, 2);
    const signature = await certifyDocument(record, trust, approved, document);

    process.env.PAYMENT_PROFILE = "cnsa-2.0";
    await assert.rejects(
      createSigningCeremony(roster, 2, certify),
      strictRefusal,
    );
    assert.equal(certify.mock.callCount(), 1);
    await assert.rejects(
      certifyDocument(record, trust, approved, document),
      strictRefusal,
    );
    assert.ok(verifyDocument(record, trust, document, signature));

    process.env.PAYMENT_PROFILE = "invalid-profile";
    await assert.rejects(
      certifyDocument(record, trust, approved, document),
      /Unknown configured payment profile/,
    );

    process.env.PAYMENT_PROFILE = "commercial";
    const restored = await certifyDocument(record, trust, approved, document);
    assert.ok(verifyDocument(record, trust, document, restored));
  } finally {
    restoreProfile();
  }
});

test("the strict SDK confines process-local bank custody to the commercial profile", (t) => {
  process.env.PAYMENT_PROFILE = "commercial";
  try {
    const dsa = new MlDsaSigner();
    const registrar = dsa.generateKeyPair("ml-dsa-65");
    const directory = new BankKeyDirectory(registrar.publicKey, () => 10);
    const sender = new SoftwareBankKeyProvider("fixture-sender", directory);
    const receiver = new SoftwareBankKeyProvider("fixture-receiver", directory);
    const signing = sender.generate("instruction-signing");
    const decryption = receiver.generate("envelope-decryption");
    for (const key of [signing, decryption]) {
      const record = {
        ...key,
        revision: 1,
        validFrom: 0,
        validUntil: 20,
        revoked: false,
      };
      directory.publish(
        record,
        dsa.sign(encodeBankKeyRecord(record), registrar.secretKey, "ml-dsa-65")
          .signature,
      );
    }
    const bytes = Buffer.from("synthetic bank instruction");
    assert.equal(
      dsa.verify(
        bytes,
        sender.sign("instruction-signing", signing.handle, bytes),
        Buffer.from(signing.publicKey, "base64"),
        "ml-dsa-65",
      ),
      true,
    );
    const envelope = encapsulateForBank(directory, receiver.subject);
    assert.deepEqual(
      receiver.decapsulate(
        envelope.handle,
        envelope.x25519EphemeralPublicKeyDer,
        envelope.kyberCiphertext,
      ),
      envelope.combinedKey,
    );
    const strictRegistrar = dsa.generateKeyPair("ml-dsa-87");
    const strictDirectory = new BankKeyDirectory(
      strictRegistrar.publicKey,
      () => 10,
      "cnsa-2.0",
    );
    assert.throws(
      () => new SoftwareBankKeyProvider(sender.subject, strictDirectory),
      strictRefusal,
    );

    process.env.PAYMENT_PROFILE = "cnsa-2.0";
    for (const operation of [
      () => new SoftwareBankKeyProvider(sender.subject, directory),
      () => sender.generate("instruction-signing"),
      () => receiver.generate("envelope-decryption"),
      () => sender.sign("instruction-signing", signing.handle, bytes),
      () => encapsulateForBank(directory, receiver.subject),
      () =>
        receiver.decapsulate(
          envelope.handle,
          envelope.x25519EphemeralPublicKeyDer,
          envelope.kyberCiphertext,
        ),
    ])
      assert.throws(operation, strictRefusal);
    t.diagnostic("Process-local bank custody refused in strict SDK operations");
  } finally {
    restoreProfile();
  }
});
