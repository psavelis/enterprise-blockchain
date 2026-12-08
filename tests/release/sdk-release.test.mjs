import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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
  verifyInstalledSdk,
  verifyRegistry,
  verifyRegistryCandidate,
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
  await assert.rejects(
    stageOrPromote("dry-run", first, policy, "0".repeat(96)),
    /exact digest/,
  );
  await assert.rejects(
    stageOrPromote("dry-run", first, policy),
    /exact digest/,
  );
  const destination = join(scratch, "deployment");
  await assert.rejects(
    stageOrPromote("install", first, policy, undefined, destination),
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
  let candidate = version;
  let taggedMetadata = metadata;
  const github = "https://api.github.com/repos/psavelis/enterprise-blockchain";
  let branchHead = policy.revision;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    if (url === github) return Response.json({ default_branch: "main" });
    if (url === github + "/branches/main")
      return Response.json({
        name: "main",
        protected: true,
        commit: { sha: branchHead },
      });
    if (url.startsWith(github + "/environments/"))
      return Response.json({
        name: url.split("/").at(-1),
        can_admins_bypass: false,
        protection_rules: [
          {
            type: "required_reviewers",
            prevent_self_review: true,
            reviewers: [{ type: "User", reviewer: { id: 1 } }],
          },
        ],
        deployment_branch_policy: {
          protected_branches: true,
          custom_branch_policies: false,
        },
      });
    if (url === distTagsUrl) {
      assert.equal(
        options.headers?.Accept,
        "application/vnd.npm.install-v1+json",
      );
      return Response.json({
        name: packageName,
        "dist-tags": { latest, "release-candidate": candidate },
        versions: { [version]: taggedMetadata },
      });
    }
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
  const checkCandidate = () => verifyRegistryCandidate(first, policy, staged);
  assert.deepEqual(await checkCandidate(), {
    ...active.manifest,
    tarball,
    integrity: metadata.dist.integrity,
    tag: "release-candidate",
  });
  candidate = undefined;
  await assert.rejects(
    checkCandidate(),
    /release-candidate tag is unavailable/,
  );
  candidate = "1.2.0";
  await assert.rejects(
    checkCandidate(),
    /release-candidate tag does not resolve/,
  );
  candidate = version;
  taggedMetadata = {
    ...metadata,
    dist: { ...metadata.dist, integrity: "sha512-conflict" },
  };
  await assert.rejects(
    checkCandidate(),
    /release-candidate SHA-512 integrity mismatch/,
  );
  taggedMetadata = {
    ...metadata,
    dist: { ...metadata.dist, tarball: "https://example.test/other.tgz" },
  };
  await assert.rejects(
    checkCandidate(),
    /Unexpected registry tarball location/,
  );
  taggedMetadata = metadata;
  // Capture registry mutations without letting the fixture invoke real npm.
  const shimDirectory = join(scratch, "registry-shim");
  const mutations = join(scratch, "registry-mutations.txt");
  mkdirSync(shimDirectory);
  const shim =
    '#!/bin/sh\ntest -z "$GH_TOKEN" -a -z "$GITHUB_TOKEN" || exit 17\nprintf "%s\\n" "$@" >> "$SDK_TEST_MUTATIONS"\n';
  writeFileSync(join(shimDirectory, "npm"), shim, { mode: 0o700 });
  const context = {
    GITHUB_REPOSITORY: "psavelis/enterprise-blockchain",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: policy.revision,
    GH_TOKEN: "fixture",
    SDK_TEST_MUTATIONS: mutations,
    PATH: shimDirectory + ":" + process.env.PATH,
  };
  const originalEnvironment = Object.fromEntries(
    Object.keys(context).map((key) => [key, process.env[key]]),
  );
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, context);
  await stageOrPromote("publish-candidate", first, policy, staged);
  const observedPublication = readFileSync(mutations, "utf8");
  assert.match(observedPublication, /^publish\n/);
  assert.match(observedPublication, /--tag=release-candidate/);

  branchHead = "0".repeat(40);
  await assert.rejects(
    stageOrPromote("publish-candidate", first, policy, staged),
    /no longer the current default-branch commit/,
  );
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0"),
    /no longer the current default-branch commit/,
  );
  assert.equal(readFileSync(mutations, "utf8"), observedPublication);
  branchHead = policy.revision;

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
  candidate = "1.2.0";
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0", setLatest),
    /release-candidate tag does not resolve/,
  );
  assert.deepEqual(tagWrites, []);
  candidate = version;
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
  candidate = "1.2.0";
  await promoteLatest(first, policy, staged, "1.2.0", setLatest);
  assert.deepEqual(tagWrites, [version]);
  taggedMetadata = {
    ...metadata,
    dist: { ...metadata.dist, integrity: "sha512-conflict" },
  };
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0", setLatest),
    /latest SHA-512 integrity mismatch/,
  );
  assert.deepEqual(tagWrites, [version]);
  latest = "1.2.0";
  candidate = version;
  taggedMetadata = metadata;
  await assert.rejects(
    promoteLatest(first, policy, staged, "1.2.0", (next) => {
      setLatest(next);
      taggedMetadata = undefined;
    }),
    /Registry package mismatch/,
  );
  assert.deepEqual(tagWrites, [version, version]);
  t.diagnostic(
    "Public npm release-candidate and latest metadata must agree with the verified SDK archive",
  );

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

test("operator-held signing attaches only a valid signature over the exact release request", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "sdk-detached-signing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const version = packageVersion();
  const approved = revision();
  mkdirSync(join(directory, "package"));
  writeFileSync(
    join(directory, "package/package.json"),
    JSON.stringify({ name: packageName, version }),
  );
  const archive = join(
    directory,
    "psavelis-enterprise-blockchain-" + version + ".tgz",
  );
  execFileSync("tar", ["-czf", archive, "package/package.json"], {
    cwd: directory,
  });
  const bytes = readFileSync(archive);
  const digest = createHash("sha384").update(bytes).digest("hex");
  const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-87");
  const enrolled = anchor(publicKey);
  const command = (op, env = {}) =>
    execFileSync(process.execPath, ["scripts/sdk-release.mjs", op, directory], {
      env: {
        ...process.env,
        SDK_BUILT_REVISION: approved,
        SDK_BUILT_SHA384: digest,
        SDK_RELEASE_SIGNER_SPKI: enrolled.spki,
        SDK_RELEASE_PRIVATE_KEY_PEM: "",
        SDK_RELEASE_SIGNATURE_BASE64: "",
        ...env,
      },
      stdio: "pipe",
    });
  assert.throws(
    () => command("prepare-signing", { SDK_BUILT_SHA384: "0".repeat(96) }),
    /differs from the build receipt/,
  );
  const request = command("prepare-signing");
  assert.deepEqual(request, readFileSync(join(directory, "manifest.json")));
  const signed = (raw, key = privateKey) =>
    sign(null, raw, key).toString("base64");
  const signature = signed(request);
  const attach = (encoded) =>
    command("attach-signature", { SDK_RELEASE_SIGNATURE_BASE64: encoded });

  assert.throws(() => attach(""), /Supply the detached release signature/);
  assert.throws(() => attach(signature + "\n"), /canonical Base64/);
  const otherKey = generateKeyPairSync("ml-dsa-87").privateKey;
  assert.throws(
    () => attach(signed(request, otherKey)),
    /Release signature refused/,
  );
  assert.throws(
    () => attach(signed(Buffer.concat([request, Buffer.from(" ")]))),
    /Release signature refused/,
  );

  const altered = Buffer.from(bytes);
  altered[altered.length - 1] ^= 1;
  writeFileSync(archive, altered);
  assert.throws(() => attach(signature), /Tarball digest mismatch/);
  writeFileSync(archive, bytes);
  assert.equal(existsSync(join(directory, "manifest.sig")), false);

  attach(signature);
  const policy = { revision: approved, version, signers: [enrolled] };
  assert.equal(verifyArtifact(directory, policy).manifest.sha384, digest);
  assert.deepEqual(
    readFileSync(join(directory, "manifest.sig")),
    Buffer.from(signature, "base64"),
  );
  assert.throws(() => attach(signature), /EEXIST/);
});

test("downstream verification checks every installed SDK copy against the approved tarball", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "sdk-installed-test-"));
  t.after(() => rmSync(scratch, { force: true, recursive: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-87");
  const version = packageVersion();
  const buildRevision = revision();
  const source = join(scratch, "package");
  const directory = join(scratch, "artifact");
  mkdirSync(source);
  mkdirSync(directory);
  const archive = join(
    directory,
    "psavelis-enterprise-blockchain-" + version + ".tgz",
  );
  const contents =
    'throw new Error("The verifier must not load the installed SDK");\n';
  const pq = "@noble/post-quantum";
  const hashes = "@noble/hashes";
  const shamir = "shamir-secret-sharing";
  const mocks = new Map([
    [pq, "0.7.1"],
    [hashes, "2.4.0"],
    [shamir, "0.0.4"],
  ]);
  const providers = Object.fromEntries(
    [...mocks].map(([name, version]) => {
      const metadata = JSON.stringify({ name, version });
      const integrity =
        "sha512-" + createHash("sha512").update(metadata).digest("base64");
      const filesSha384 = createHash("sha384")
        .update(
          JSON.stringify([
            ["index.js", createHash("sha384").update(contents).digest("hex")],
            [
              "package.json",
              createHash("sha384").update(metadata).digest("hex"),
            ],
          ]),
        )
        .digest("hex");
      return [
        name,
        {
          name,
          version,
          integrity,
          filesSha384,
          dependencies: name === pq ? [hashes] : [],
        },
      ];
    }),
  );
  writeFileSync(join(source, "index.js"), contents);
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({
      name: packageName,
      version,
      main: "./index.js",
      dependencies: { [pq]: mocks.get(pq), [shamir]: mocks.get(shamir) },
      peerDependencies: { starknet: "^10.8.0" },
      peerDependenciesMeta: { starknet: { optional: true } },
    }),
  );
  mkdirSync(join(source, "dist"));
  const inventoryPath = join(source, "dist", "sdk-provider-integrity.json");
  const inventory = {
    version: 2,
    entrypoints: { [pq]: pq, [shamir]: shamir },
    packages: providers,
  };
  writeFileSync(inventoryPath, JSON.stringify(inventory));
  execFileSync("tar", ["-czf", archive, "package"], { cwd: scratch });
  const bytes = readFileSync(archive);
  const sha384 = createHash("sha384").update(bytes).digest("hex");
  signArtifact(directory, privateKey, { revision: buildRevision, sha384 });
  const policy = {
    revision: buildRevision,
    version,
    signers: [anchor(publicKey)],
  };

  const consumer = join(scratch, "consumer");
  const modules = join(consumer, "node_modules");
  const wrapper = join(modules, "example-wrapper");
  const direct = join(modules, packageName);
  const alias = join(wrapper, "node_modules", "sdk-alias");
  mkdirSync(wrapper, { recursive: true });
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "example-consumer",
      version: "1.0.0",
      dependencies: { [packageName]: version },
      devDependencies: { "example-wrapper": "1.0.0" },
    }),
  );
  writeFileSync(
    join(wrapper, "package.json"),
    JSON.stringify({
      name: "example-wrapper",
      version: "1.0.0",
      dependencies: { "sdk-alias": "npm:" + packageName + "@" + version },
    }),
  );
  cpSync(source, direct, { recursive: true });
  cpSync(source, alias, { recursive: true });

  const putProvider = (path, name, version = mocks.get(name)) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(
      join(path, "package.json"),
      JSON.stringify({ name, version }),
    );
    writeFileSync(join(path, "index.js"), contents);
  };
  putProvider(join(modules, pq), pq);
  putProvider(join(modules, hashes), hashes);
  const installedShamir = join(modules, shamir);
  const nestedShamir = join(wrapper, "node_modules", shamir);
  putProvider(installedShamir, shamir);
  putProvider(nestedShamir, shamir);
  const nested = join(wrapper, "node_modules", pq);
  const nestedHashes = join(nested, "node_modules", hashes);
  putProvider(nested, pq);
  putProvider(nestedHashes, hashes);

  const expectedProvider = (path, name) => {
    const { version, integrity, filesSha384 } = providers[name];
    return { path, name, version, integrity, filesSha384 };
  };
  const hoisted = [
    expectedProvider("node_modules/" + hashes, hashes),
    expectedProvider("node_modules/" + pq, pq),
    expectedProvider("node_modules/" + shamir, shamir),
  ];
  const nestedProviders = [
    expectedProvider("node_modules/example-wrapper/node_modules/" + pq, pq),
    expectedProvider(
      "node_modules/example-wrapper/node_modules/" +
        pq +
        "/node_modules/" +
        hashes,
      hashes,
    ),
    expectedProvider(
      "node_modules/example-wrapper/node_modules/" + shamir,
      shamir,
    ),
  ];
  const verify = () => verifyInstalledSdk(directory, policy, sha384, consumer);
  const receipt = verify();
  const selectPeer = (peer) =>
    verifyInstalledSdk(directory, policy, sha384, consumer, {
      optionalPeers: [peer],
    });
  assert.throws(() => selectPeer(pq), /Select a declared optional SDK peer/);
  assert.throws(
    () => selectPeer("starknet"),
    /Missing selected SDK provider dependency: .* -> starknet/,
  );
  assert.equal(
    receipt.integrity,
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
  );
  assert.deepEqual(receipt.installations, [
    {
      path: "node_modules/" + packageName,
      version,
      files: 3,
      providers: hoisted,
    },
    {
      path: "node_modules/example-wrapper/node_modules/sdk-alias",
      version,
      files: 3,
      providers: nestedProviders,
    },
  ]);
  const cliReceipt = execFileSync(
    process.execPath,
    ["scripts/sdk-release.mjs", "verify-installed", directory, consumer],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        npm_config_depth: "0",
        SDK_STAGED_SHA384: sha384,
        SDK_RELEASE_POLICY: JSON.stringify(policy),
      },
    },
  );
  assert.deepEqual(JSON.parse(cliReceipt), {
    operation: "verify-installed",
    ...receipt,
  });
  assert.throws(
    () => verifyInstalledSdk(directory, policy, undefined, consumer),
    /exact digest accepted by staging/,
  );
  assert.throws(
    () =>
      verifyInstalledSdk(
        directory,
        { ...policy, signers: [] },
        sha384,
        consumer,
      ),
    /unknown, revoked or ambiguous/,
  );

  putProvider(nestedHashes, hashes, "2.3.0");
  assert.throws(verify, /Installed SDK provider version differs.*hashes/);
  putProvider(nestedHashes, hashes);
  const unexpectedProviderFile = join(nestedHashes, "index.js");
  writeFileSync(unexpectedProviderFile, "// Unapproved provider file\n");
  assert.throws(verify, /Installed SDK provider files differ.*hashes/);
  putProvider(nestedHashes, hashes);
  rmSync(join(modules, hashes), { recursive: true });
  assert.throws(verify, /Missing SDK cryptographic provider: @noble\/hashes/);
  putProvider(join(modules, hashes), hashes);

  putProvider(nestedShamir, shamir, "0.0.3");
  assert.throws(verify, /Installed SDK provider version differs.*shamir/);
  putProvider(nestedShamir, shamir);
  writeFileSync(join(nestedShamir, "index.js"), "// Unapproved fixture file\n");
  assert.throws(verify, /Installed SDK provider files differ.*shamir/);
  putProvider(nestedShamir, shamir);
  rmSync(installedShamir, { recursive: true });
  assert.throws(
    verify,
    /Missing SDK cryptographic provider: shamir-secret-sharing/,
  );
  putProvider(installedShamir, shamir);

  const incomplete = join(scratch, "incomplete-inventory");
  mkdirSync(incomplete);
  const incompleteArchive = join(incomplete, basename(archive));
  writeFileSync(
    inventoryPath,
    JSON.stringify({ ...inventory, entrypoints: { [pq]: pq } }),
  );
  execFileSync("tar", ["-czf", incompleteArchive, "package"], { cwd: scratch });
  writeFileSync(inventoryPath, JSON.stringify(inventory));
  const incompleteDigest = createHash("sha384")
    .update(readFileSync(incompleteArchive))
    .digest("hex");
  signArtifact(incomplete, privateKey, {
    revision: buildRevision,
    sha384: incompleteDigest,
  });
  assert.throws(
    () => verifyInstalledSdk(incomplete, policy, incompleteDigest, consumer),
    /provider inventory must cover all required runtime dependencies/,
  );

  const wrapperManifest = join(wrapper, "package.json");
  const aliasManifest = join(alias, "package.json");
  const originalWrapper = readFileSync(wrapperManifest);
  const originalAlias = readFileSync(aliasManifest);
  const retiredVersion = "0.0.1";
  const retiredWrapper = JSON.parse(originalWrapper);
  retiredWrapper.dependencies["sdk-alias"] =
    "npm:" + packageName + "@" + retiredVersion;
  writeFileSync(wrapperManifest, JSON.stringify(retiredWrapper));
  writeFileSync(
    aliasManifest,
    JSON.stringify({ ...JSON.parse(originalAlias), version: retiredVersion }),
  );
  assert.throws(
    verify,
    /Installed SDK version differs from approved release.*sdk-alias/,
  );
  writeFileSync(wrapperManifest, originalWrapper);
  writeFileSync(aliasManifest, originalAlias);

  const aliasEntry = join(alias, "index.js");
  writeFileSync(
    aliasEntry,
    "// Changed installed copy with unchanged metadata\n",
  );
  assert.throws(verify, /Installed SDK file differs.*sdk-alias/);
  writeFileSync(aliasEntry, contents);

  const extra = join(direct, "unexpected.js");
  writeFileSync(extra, "// Unexpected installed file\n");
  assert.throws(verify, /Installed SDK file set differs/);
  rmSync(extra);

  rmSync(aliasEntry);
  symlinkSync(join(direct, "index.js"), aliasEntry);
  assert.throws(verify, /SDK package entry must be a regular file/);
  rmSync(aliasEntry);
  writeFileSync(aliasEntry, contents);

  const workspace = join(consumer, "apps", "settlement");
  const workspaceSdk = join(workspace, "node_modules", packageName);
  const workspaceLink = join(modules, "settlement");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    join(workspace, "package.json"),
    JSON.stringify({ name: "settlement", version: "1.0.0" }),
  );
  cpSync(source, workspaceSdk, { recursive: true });
  symlinkSync(workspace, workspaceLink);
  assert.deepEqual(verify().installations, [
    {
      path: "apps/settlement/node_modules/" + packageName,
      version,
      files: 3,
      providers: hoisted,
    },
    ...receipt.installations,
  ]);

  const linkedSdk = join(modules, "linked-sdk");
  symlinkSync(direct, linkedSdk);
  assert.throws(verify, /Installed SDK must be a physical package copy/);
  rmSync(linkedSdk);

  const externalLink = join(modules, "external-workspace");
  symlinkSync(source, externalLink);
  assert.throws(verify, /Consumer package tree extends outside/);
  rmSync(externalLink);

  const empty = join(scratch, "empty");
  mkdirSync(empty);
  writeFileSync(
    join(empty, "package.json"),
    JSON.stringify({ name: "retired-consumer", version: "1.0.0" }),
  );
  assert.throws(
    () => verifyInstalledSdk(directory, policy, sha384, empty),
    /No installed SDK found/,
  );
});
