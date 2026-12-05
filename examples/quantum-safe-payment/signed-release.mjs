import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageName = "@psavelis/enterprise-blockchain";
const algorithm = "ml-dsa-87";
const domain = "enterprise-blockchain:sdk-release/v1";
const root = fileURLToPath(new URL("../../", import.meta.url));
const staging = mkdtempSync(join(tmpdir(), "strict-payment-release-"));
const install = join(staging, "consumer");
const packed = join(staging, "packed");
const evidence = process.argv[2] ? resolve(process.argv[2]) : undefined;
const sha384 = (bytes) => createHash("sha384").update(bytes).digest("hex");
const run = (argv, cwd = root, options = {}) =>
  execFileSync(argv[0], argv.slice(1), { cwd, stdio: "inherit", ...options });

function anchor(key) {
  const spki = key.export({ type: "spki", format: "der" });
  return { id: sha384(spki), spki: spki.toString("base64"), status: "active" };
}

function attest(revision, filename, artifact, signer) {
  const manifest = Buffer.from(
    JSON.stringify({
      domain,
      revision,
      filename,
      size: artifact.length,
      sha384: sha384(artifact),
      algorithm,
      signer: anchor(signer.publicKey).id,
    }) + "\n",
  );
  return { manifest, signature: sign(null, manifest, signer.privateKey) };
}

function verifyArtifact(
  expectedRevision,
  filename,
  artifact,
  proof,
  provisioned,
) {
  const manifest = JSON.parse(proof.manifest.toString("utf8"));
  const approved = provisioned.get(manifest.signer);
  if (approved?.status !== "active")
    throw new Error("Release signer is untrusted or revoked");
  const spki = Buffer.from(approved.spki, "base64");
  assert.equal(sha384(spki), manifest.signer);
  const key = createPublicKey({ key: spki, type: "spki", format: "der" });
  if (
    key.asymmetricKeyType !== algorithm ||
    manifest.algorithm !== algorithm ||
    !verify(null, proof.manifest, key, proof.signature)
  )
    throw new Error("Release manifest signature refused");
  if (
    manifest.domain !== domain ||
    manifest.revision !== expectedRevision ||
    manifest.filename !== filename ||
    manifest.size !== artifact.length ||
    manifest.sha384 !== sha384(artifact)
  )
    throw new Error(
      "Release artifact or revision differs from signed manifest",
    );
  return manifest;
}

try {
  mkdirSync(install);
  mkdirSync(packed);
  if (evidence) mkdirSync(evidence);
  const output = { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] };
  const revision = run(["git", "rev-parse", "HEAD"], root, output).trim();
  assert.equal(
    run(
      ["git", "status", "--porcelain", "--untracked-files=normal"],
      root,
      output,
    ).trim(),
    "",
    "Commit tracked changes before signing the artifact",
  );
  run(["npm", "run", "prepublishOnly", "-w", packageName]);
  const [{ filename }] = JSON.parse(
    run(
      [
        "npm",
        "pack",
        "-w",
        packageName,
        "--pack-destination",
        packed,
        "--json",
      ],
      root,
      output,
    ),
  );
  const artifact = readFileSync(join(packed, filename));
  const original = generateKeyPairSync(algorithm);
  const replacement = generateKeyPairSync(algorithm);
  const outsider = generateKeyPairSync(algorithm);

  // The local release operator provisions trusted public keys outside the package.
  const firstKey = anchor(original.publicKey);
  const replacementKey = anchor(replacement.publicKey);
  const trust = new Map([[firstKey.id, firstKey]]);
  const first = attest(revision, filename, artifact, original);
  verifyArtifact(revision, filename, artifact, first, trust);
  const altered = Buffer.from(artifact);
  altered[0] ^= 1;
  assert.throws(
    () => verifyArtifact(revision, filename, altered, first, trust),
    /artifact or revision/,
  );
  assert.throws(
    () =>
      verifyArtifact(
        "0".repeat(revision.length),
        filename,
        artifact,
        first,
        trust,
      ),
    /artifact or revision/,
  );
  const edited = Buffer.from(first.manifest);
  edited[edited.length - 1] = 32;
  assert.throws(
    () =>
      verifyArtifact(
        revision,
        filename,
        artifact,
        { ...first, manifest: edited },
        trust,
      ),
    /signature refused/,
  );
  const untrusted = attest(revision, filename, artifact, outsider);
  assert.throws(
    () => verifyArtifact(revision, filename, artifact, untrusted, trust),
    /untrusted or revoked/,
  );
  const rotated = attest(revision, filename, artifact, replacement);
  assert.throws(
    () => verifyArtifact(revision, filename, artifact, rotated, trust),
    /untrusted or revoked/,
  );
  trust.set(firstKey.id, { ...firstKey, status: "revoked" });
  trust.set(replacementKey.id, replacementKey);
  assert.throws(
    () => verifyArtifact(revision, filename, artifact, first, trust),
    /untrusted or revoked/,
  );
  const manifest = verifyArtifact(revision, filename, artifact, rotated, trust);

  // Install the same verified buffer in an isolated consumer after trust checks pass.
  writeFileSync(join(install, filename), artifact, { mode: 0o400, flag: "wx" });
  writeFileSync(
    join(install, "package.json"),
    JSON.stringify({
      name: "local-cnsa-payment-consumer",
      private: true,
      type: "module",
    }),
  );
  run(
    [
      "npm",
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "./" + filename,
    ],
    install,
  );
  copyFileSync(
    new URL("../kyber-kem-key-exchange/consumer-check.mjs", import.meta.url),
    join(install, "consumer-check.mjs"),
  );
  run([process.execPath, "consumer-check.mjs"], install);
  for (const name of ["index.ts", "officer.ts"])
    copyFileSync(new URL("./" + name, import.meta.url), join(install, name));
  for (const profile of ["commercial", "cnsa-2.0"])
    run([process.execPath, "index.ts", "--profile=" + profile], install, {
      env: { ...process.env, PAYMENT_PACKED_SDK: "1" },
    });

  if (evidence) {
    writeFileSync(join(evidence, filename), artifact, { flag: "wx" });
    writeFileSync(join(evidence, "manifest.json"), rotated.manifest, {
      flag: "wx",
    });
    writeFileSync(join(evidence, "manifest.sig"), rotated.signature, {
      flag: "wx",
    });
    writeFileSync(
      join(evidence, "trust.json"),
      JSON.stringify([...trust.values()], null, 2) + "\n",
      { flag: "wx" },
    );
  }
  console.log(
    "Verified ML-DSA-87 signed release, artifact tampering, manifest tampering, signer revocation and authorized rotation.",
  );
  console.log(JSON.stringify(manifest));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
