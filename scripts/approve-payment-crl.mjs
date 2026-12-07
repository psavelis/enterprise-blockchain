import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

function sha384(bytes) {
  return createHash("sha384").update(bytes).digest("hex");
}

function openssl(...args) {
  return execFileSync(process.env.PAYMENT_OPENSSL ?? "openssl", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
    maxBuffer: 8192,
  });
}

function certificate(path) {
  const pem = readFileSync(path, "utf8");
  const cert = new X509Certificate(pem);
  assert.equal(pem.match(/-----BEGIN CERTIFICATE-----/g)?.length, 1);
  assert.equal(cert.publicKey.asymmetricKeyType, "ml-dsa-87");
  return cert;
}

function crlTime(details, field) {
  const pattern = new RegExp(
    "^" + field + "=(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}Z)$",
    "m",
  );
  const value = details.match(pattern)?.[1];
  assert.ok(value, "CRL requires " + field);
  return new Date(value.replace(" ", "T")).toISOString();
}

function number(value) {
  assert.match(value, /^(?:0|[1-9][0-9]{0,48})$/);
  return BigInt(value);
}

function sync(path) {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

function verifyCrl(input, issuerPath, leafPath, scratch) {
  const crl = readFileSync(input);
  assert.match(
    crl.toString("utf8"),
    /^[\r\n\t ]*-----BEGIN X509 CRL-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END X509 CRL-----[\r\n\t ]*$/,
    "Provide a single PEM-encoded certificate revocation list",
  );
  const issuer = certificate(issuerPath);
  const leaf = certificate(leafPath);
  assert.ok(
    issuer.ca &&
      !leaf.ca &&
      leaf.checkIssued(issuer) &&
      leaf.verify(issuer.publicKey),
    "The reference leaf must belong to the enrolled direct issuer",
  );
  const ca = join(scratch, "issuer.pem");
  const reference = join(scratch, "reference.pem");
  const status = join(scratch, "status.crl");
  writeFileSync(ca, issuer.toString());
  writeFileSync(reference, leaf.toString());
  writeFileSync(status, crl);
  // Use the same direct issuer and CRL path validation as the payment SDK.
  openssl(
    "verify",
    "-trusted",
    ca,
    "-no-CAfile",
    "-no-CApath",
    "-no-CAstore",
    "-verify_depth",
    "0",
    "-x509_strict",
    "-check_ss_sig",
    "-CRLfile",
    status,
    "-crl_check",
    reference,
  );
  const details = openssl(
    "crl",
    "-in",
    status,
    "-noout",
    "-crlnumber",
    "-dateopt",
    "iso_8601",
    "-lastupdate",
    "-nextupdate",
  );
  const sequence = details.match(/^crlNumber=0x([a-f0-9]{1,40})$/im)?.[1];
  assert.ok(sequence, "A numbered issuer CRL is required");
  const thisUpdate = crlTime(details, "lastUpdate");
  const nextUpdate = crlTime(details, "nextUpdate");
  const now = Date.now();
  assert.ok(
    Date.parse(thisUpdate) <= now && now < Date.parse(nextUpdate),
    "CRL is outside its validity interval",
  );
  return {
    version: 1,
    issuerSha384: sha384(issuer.raw),
    crlNumber: BigInt("0x" + sequence).toString(),
    thisUpdate,
    nextUpdate,
    crlSha384: sha384(crl),
  };
}

function advance(candidate, issuer, leaf, output, minimum) {
  const path = resolve(output);
  const parent = dirname(path);
  const lock = path + ".lock";
  mkdirSync(lock, { mode: 0o700 });
  try {
    const current = lstatSync(path, { throwIfNoEntry: false });
    assert.ok(
      !current || current.isFile(),
      "CRL approval record must be a regular file",
    );
    const scratch = mkdtempSync(join(parent, ".crl-approval-"));
    try {
      const record = verifyCrl(candidate, issuer, leaf, scratch);
      if (current) {
        assert.equal(
          minimum,
          undefined,
          "Existing approval cannot be initialized again",
        );
        const previous = JSON.parse(readFileSync(path, "utf8"));
        assert.equal(previous.version, 1, "Unsupported existing CRL approval");
        assert.equal(
          previous.issuerSha384,
          record.issuerSha384,
          "Use a new approval path for a new issuer",
        );
        assert.match(previous.crlSha384, /^[a-f0-9]{96}$/);
        const prior = number(previous.crlNumber);
        const next = number(record.crlNumber);
        assert.ok(next >= prior, "CRL sequence went backwards");
        if (next === prior) {
          assert.equal(
            record.crlSha384,
            previous.crlSha384,
            "CRL sequence already approved for different bytes",
          );
          sync(parent);
          return previous;
        }
        assert.equal(typeof previous.thisUpdate, "string");
        assert.ok(
          record.thisUpdate >= previous.thisUpdate,
          "CRL issue time went backwards",
        );
      } else {
        assert.ok(
          minimum !== undefined,
          "Initialize with an independently approved minimum CRL number",
        );
        assert.ok(
          number(record.crlNumber) >= number(minimum),
          "CRL number is below the approved minimum",
        );
      }
      const pending = join(scratch, "approval.json");
      writeFileSync(pending, JSON.stringify(record) + "\n", {
        flag: "wx",
        mode: 0o640,
      });
      sync(pending);
      renameSync(pending, path);
      sync(parent);
      return record;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    rmdirSync(lock);
  }
}

const args = process.argv.slice(2);
const [candidate, issuer, leaf, approval, option, minimum] = args;
assert.ok(
  args.length === 4 || (args.length === 6 && option === "--initialize"),
  "Pass CRL ISSUER REFERENCE_LEAF APPROVAL [--initialize MINIMUM_CRL_NUMBER]",
);
console.log(
  JSON.stringify(advance(candidate, issuer, leaf, approval, minimum)),
);
