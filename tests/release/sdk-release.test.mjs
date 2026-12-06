import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  anchor,
  packageName,
  packageVersion,
  promoteLatest,
  revision,
  signArtifact,
  stageOrPromote,
  verifyArtifact,
  verifyRegistry,
} from "../../scripts/sdk-release.mjs";

test("release verification uses independent trust and the exact staged bytes", async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "sdk-trust-test-"));
  t.after(() => rmSync(scratch, { force: true, recursive: true }));
  const original = generateKeyPairSync("ml-dsa-87"),
    replacement = generateKeyPairSync("ml-dsa-87");
  const version = packageVersion(),
    filename = "psavelis-enterprise-blockchain-" + version + ".tgz";
  mkdirSync(join(scratch, "package"));
  writeFileSync(
    join(scratch, "package/package.json"),
    JSON.stringify({ name: packageName, version }),
  );
  const make = (dir, key) => {
    mkdirSync(dir);
    execFileSync("tar", ["-czf", join(dir, filename), "package/package.json"], {
      cwd: scratch,
    });
    const receipt = {
      revision: revision(),
      sha384: createHash("sha384")
        .update(readFileSync(join(dir, filename)))
        .digest("hex"),
    };
    assert.throws(
      () => signArtifact(dir, key, { ...receipt, revision: "0".repeat(40) }),
      /build revision mismatch/,
    );
    assert.throws(
      () => signArtifact(dir, key, { ...receipt, sha384: "0".repeat(96) }),
      /differs from the build receipt/,
    );
    signArtifact(dir, key, receipt);
  };
  const first = join(scratch, "first"),
    rotated = join(scratch, "rotation");
  make(first, original.privateKey);
  make(rotated, replacement.privateKey);
  const signer = anchor(original.publicKey),
    policy = { revision: revision(), version, signers: [signer] };
  const active = verifyArtifact(first, policy);
  assert.throws(
    () => verifyArtifact(first, { ...policy, signers: [] }),
    /unknown, revoked or ambiguous/,
  );
  assert.throws(
    () => verifyArtifact(first, { ...policy, signers: undefined }),
    /trust is missing/,
  );
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        ["scripts/sdk-release.mjs", "stage", first],
        { env: { ...process.env, SDK_RELEASE_POLICY: "" }, stdio: "pipe" },
      ),
    /Provision the release trust policy/,
  );
  assert.throws(
    () => verifyArtifact(first, { ...policy, revision: "0".repeat(40) }),
    /Unapproved release revision/,
  );
  assert.throws(
    () => verifyArtifact(first, { ...policy, version: "999.0.0" }),
    /Unapproved release version/,
  );
  assert.throws(
    () => verifyArtifact(rotated, policy),
    /unknown, revoked or ambiguous/,
  );
  const afterRotation = {
    ...policy,
    signers: [{ ...signer, status: "revoked" }, anchor(replacement.publicKey)],
  };
  assert.throws(
    () => verifyArtifact(first, afterRotation),
    /unknown, revoked or ambiguous/,
  );
  assert.deepEqual(
    verifyArtifact(rotated, afterRotation).manifest.signer,
    afterRotation.signers[1].id,
  );
  assert.throws(
    () => stageOrPromote("dry-run", first, policy, "0".repeat(96)),
    /exact digest/,
  );
  assert.throws(() => stageOrPromote("dry-run", first, policy), /exact digest/);
  const destination = join(scratch, "deployment");
  assert.throws(
    () => stageOrPromote("install", first, policy, undefined, destination),
    /exact digest/,
  );
  assert.throws(() => readFileSync(join(destination, "payment.js")), /ENOENT/);
  const registryRoot = "https://registry.npmjs.org/";
  const metadataUrl =
    registryRoot + encodeURIComponent(packageName) + "/" + version;
  const distTagsUrl = registryRoot + encodeURIComponent(packageName);
  const tarball =
    registryRoot + packageName + "/-/" + filename.replace("psavelis-", "");
  const metadata = {
    name: packageName,
    version,
    dist: {
      tarball,
      integrity:
        "sha512-" + createHash("sha512").update(active.bytes).digest("base64"),
    },
  };
  let registryBytes = active.bytes;
  let registryStatus = 200;
  let latest = "1.2.0";
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    if (url === distTagsUrl) return Response.json({ "dist-tags": { latest } });
    if (url === metadataUrl)
      return Response.json(metadata, { status: registryStatus });
    assert.equal(url, tarball);
    return new Response(registryBytes);
  });
  const checkRegistry = () =>
    verifyRegistry(first, policy, active.manifest.sha384);
  await assert.rejects(
    verifyRegistry(first, policy, "0".repeat(96)),
    /exact digest/,
  );
  await assert.rejects(
    verifyRegistry(first, { ...policy, signers: [] }, active.manifest.sha384),
    /unknown, revoked or ambiguous/,
  );
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.deepEqual(await checkRegistry(), {
    ...active.manifest,
    tarball,
    integrity: metadata.dist.integrity,
  });
  registryBytes = Buffer.from(active.bytes);
  registryBytes[0] ^= 1;
  await assert.rejects(checkRegistry(), /differs from the signed manifest/);
  registryBytes = active.bytes;
  metadata.dist.integrity = "sha512-wrong";
  await assert.rejects(checkRegistry(), /SHA-512 integrity mismatch/);
  metadata.dist.tarball = "https://example.test/package.tgz";
  const callsBeforeUnexpectedLocation = fetchMock.mock.callCount();
  await assert.rejects(checkRegistry(), /Unexpected registry tarball location/);
  assert.equal(fetchMock.mock.callCount() - callsBeforeUnexpectedLocation, 1);
  registryStatus = 404;
  await assert.rejects(checkRegistry(), /HTTP 404/);

  registryStatus = 200;
  metadata.dist.tarball = tarball;
  metadata.dist.integrity =
    "sha512-" + createHash("sha512").update(active.bytes).digest("base64");
  const staged = active.manifest.sha384;
  const tagWrites = [];
  const setLatest = (version) => {
    tagWrites.push(version);
    latest = version;
  };
  await assert.rejects(
    promoteLatest(first, policy, staged, undefined, setLatest),
    /Pin the currently approved latest/,
  );
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.1.0", setLatest),
    /tag changed since release approval/,
  );
  registryBytes = Buffer.from(active.bytes);
  registryBytes[0] ^= 1;
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0", setLatest),
    /differs from the signed manifest/,
  );
  assert.deepEqual(tagWrites, []);
  registryBytes = active.bytes;
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0", () => {}),
    /does not resolve to the verified release/,
  );
  const promoted = await promoteLatest(
    first,
    policy,
    staged,
    "1.2.0",
    setLatest,
  );
  assert.equal(promoted.previousLatest, "1.2.0");
  assert.equal(promoted.latest, version);
  assert.deepEqual(tagWrites, [version]);
  await promoteLatest(first, policy, staged, "1.2.0", setLatest);
  assert.deepEqual(tagWrites, [version]);

  const archive = join(first, filename),
    tampered = Buffer.from(active.bytes);
  tampered[0] ^= 1;
  writeFileSync(archive, tampered);
  assert.throws(() => verifyArtifact(first, policy), /Tarball digest mismatch/);
  writeFileSync(archive, active.bytes);
  const path = join(first, "manifest.json");
  const raw = readFileSync(path);
  rmSync(path);
  writeFileSync(path, Buffer.concat([raw, Buffer.from(" ")]));
  assert.throws(
    () => verifyArtifact(first, policy),
    /Release signature refused/,
  );
});
