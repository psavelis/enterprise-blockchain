import assert from "node:assert/strict";
import test from "node:test";
import {
  MlDsaSigner,
  createSigningCeremony,
  certifyDocument,
  verifyDocument,
} from "../modules/mpc/src/index.js";

test("Recovery authenticates the roster, threshold, public key and document commitment", async () => {
  const signer = new MlDsaSigner();
  const authority = signer.generateKeyPair("ml-dsa-65");
  const { record, shares } = await createSigningCeremony(
    ["a", "b", "c", "d", "e"],
    3,
    (message) =>
      signer.sign(message, authority.secretKey, "ml-dsa-65").signature,
  );
  const trust = {
    ceremonyId: record.id,
    authorityPublicKey: authority.publicKey,
  };
  const doc = Buffer.from("Supplier invoice");
  const signature = await certifyDocument(record, trust, shares.slice(2), doc);
  assert(verifyDocument(record, trust, doc, signature));
  const submitted = Buffer.from(doc);
  const pending = certifyDocument(record, trust, shares.slice(0, 3), submitted);
  submitted.fill(0);
  const approved = await pending;
  assert(verifyDocument(record, trust, doc, approved));
  assert(!verifyDocument(record, trust, submitted, approved));
  assert(!verifyDocument(record, trust, Buffer.from("Replacement"), signature));
  assert(
    !verifyDocument(record, { ...trust, ceremonyId: "old" }, doc, signature),
  );
  await assert.rejects(
    certifyDocument(
      { ...record, threshold: 2 },
      trust,
      shares.slice(0, 2),
      doc,
    ),
    /Untrusted/,
  );
  await assert.rejects(
    certifyDocument(record, trust, [shares[0]!, shares[0]!, shares[2]!], doc),
    /threshold/,
  );
  await assert.rejects(
    certifyDocument(
      record,
      trust,
      [shares[1]!, shares[3]!, { ...shares[0]!, bytes: shares[4]!.bytes }],
      doc,
    ),
    /signed ceremony/,
  );
});
