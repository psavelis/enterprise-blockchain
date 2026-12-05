import assert from "node:assert/strict";
import {
  MlDsaSigner,
  createSigningCeremony,
  certifyDocument,
  verifyDocument,
} from "../../modules/mpc/src/index.js";

const signer = new MlDsaSigner();
const authority = signer.generateKeyPair("ml-dsa-65");
const certify = (bytes: Uint8Array) =>
  signer.sign(bytes, authority.secretKey, "ml-dsa-65").signature;
const custodians = ["ops", "risk", "audit", "legal", "treasury"];
const { record, shares } = await createSigningCeremony(custodians, 3, certify);
const other = await createSigningCeremony(custodians, 3, certify);
const trust = {
  ceremonyId: record.id,
  authorityPublicKey: authority.publicKey,
};
const document = Buffer.from("Synthetic certificate for lot 2026-03-001");
const approved = [shares[0]!, shares[2]!, shares[4]!];
const signature = await certifyDocument(record, trust, approved, document);
assert(verifyDocument(record, trust, document, signature));
console.log(
  "3 of 5 recovered the enrolled ML-DSA-65 key; original document verified",
);
await assert.rejects(
  certifyDocument(record, trust, approved.slice(0, 2), document),
  /threshold/,
);
await assert.rejects(
  certifyDocument(
    record,
    trust,
    [shares[0]!, other.shares[2]!, shares[4]!],
    document,
  ),
  /signed ceremony/,
);
assert.equal(
  verifyDocument(record, trust, Buffer.from("Changed certificate"), signature),
  false,
);
console.log(
  "Custody refused two shares and mixed ceremonies; provenance refused the changed document",
);
