import assert from "node:assert/strict";
import test from "node:test";
import {
  BankKeyDirectory,
  SoftwareBankKeyProvider,
  MlDsaSigner,
  encodeBankKeyRecord,
  encapsulateForBank,
} from "../modules/mpc/src/index";
test("registrar controls validity, revision, purpose, custody and revocation", () => {
  const dsa = new MlDsaSigner();
  const root = dsa.generateKeyPair("ml-dsa-65");
  let now = 7;
  const directory = new BankKeyDirectory(root.publicKey, () => now);
  const bank = new SoftwareBankKeyProvider("bank-a", directory);
  const other = new SoftwareBankKeyProvider("bank-b", directory);
  const key = bank.generate("instruction-signing");
  const record = {
    ...key,
    validFrom: 8,
    validUntil: 10,
    revision: 1,
    revoked: false,
  };
  const attest = (r: typeof record) =>
    dsa.sign(encodeBankKeyRecord(r), root.secretKey, "ml-dsa-65").signature;
  const sig = attest(record);
  assert.throws(
    () => directory.publish({ ...record, subject: other.subject }, sig),
    /Untrusted/,
  );
  directory.publish(record, sig);
  const pay = Buffer.from("synthetic instruction");
  assert.throws(
    () => bank.sign("instruction-signing", key.handle, pay),
    /unavailable/,
  );
  now = 8;
  assert(
    dsa.verify(
      pay,
      bank.sign("instruction-signing", key.handle, pay),
      Buffer.from(key.publicKey, "base64"),
      "ml-dsa-65",
    ),
  );
  assert.throws(
    () => other.sign("instruction-signing", key.handle, pay),
    /unavailable/,
  );
  assert.throws(
    () => bank.sign("officer-approval", key.handle, pay),
    /unavailable/,
  );
  now = 10;
  assert.throws(
    () => bank.sign("instruction-signing", key.handle, pay),
    /unavailable/,
  );
  const retired = { ...record, revoked: true, revision: 2 };
  directory.publish(retired, attest(retired));
  assert.throws(() => directory.publish(record, sig), /revision/);
  now = 9;
  assert.throws(
    () => bank.sign("instruction-signing", key.handle, pay),
    /unavailable/,
  );
  const kem = {
    ...bank.generate("envelope-decryption"),
    revision: 1,
    validFrom: 8,
    validUntil: 10,
    revoked: false,
  };
  directory.publish(kem, attest(kem));
  const wrapped = encapsulateForBank(directory, bank.subject);
  assert.deepEqual(
    bank.decapsulate(
      kem.handle,
      wrapped.x25519EphemeralPublicKeyDer,
      wrapped.kyberCiphertext,
    ),
    wrapped.combinedKey,
  );
});
