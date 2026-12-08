import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  renameSync,
  rmdirSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { stripTypeScriptTypes } from "node:module";
import { checkHostedReleaseSource } from "./sdk-release-approvals.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const packageName = "@psavelis/enterprise-blockchain";
const algorithm = "ml-dsa-87";
const domain = "enterprise-blockchain:sdk-release/v2";
const registry = "https://registry.npmjs.org";
const registryPackage = registry + "/" + encodeURIComponent(packageName);
const candidateTag = "release-candidate";
const sdkWorkspace = "packages/enterprise-blockchain";
const providerInventoryFile = "dist/sdk-provider-integrity.json";
const sha384 = (bytes) => createHash("sha384").update(bytes).digest("hex");
const sha512Integrity = (bytes) =>
  "sha512-" + createHash("sha512").update(bytes).digest("base64");
const run = (cmd, args, cwd = root, opts = {}) =>
  execFileSync(cmd, args, { cwd, stdio: "inherit", ...opts });
const capture = (cmd, args) =>
  run(cmd, args, root, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeNew = (path, bytes) =>
  writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
const filenameFor = (version) => {
  // Use the pack filename derived from trusted local metadata before reading any artifact.
  assert.match(
    version,
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
  );
  return "psavelis-enterprise-blockchain-" + version + ".tgz";
};
export const packageVersion = () =>
  readJson(join(root, "packages/enterprise-blockchain/package.json")).version;
export const revision = () => capture("git", ["rev-parse", "HEAD"]);

export function pack(directory) {
  assert.equal(
    capture("git", ["status", "--porcelain", "--untracked-files=normal"]),
    "",
    "Commit all source changes before packing",
  );
  const buildRevision = revision();
  mkdirSync(directory);
  run("npm", ["run", "prepublishOnly", "-w", packageName]);
  writeNew(
    join(root, sdkWorkspace, providerInventoryFile),
    JSON.stringify(collectProviderInventory(buildRevision)) + "\n",
  );
  const [record] = JSON.parse(
    capture("npm", [
      "pack",
      "-w",
      packageName,
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      directory,
    ]),
  );
  assert.equal(record.name, packageName);
  assert.equal(record.filename, filenameFor(packageVersion()));
  assert.equal(
    revision(),
    buildRevision,
    "Build revision changed while packing",
  );
  return {
    revision: buildRevision,
    sha384: sha384(readFileSync(join(directory, record.filename))),
  };
}

export function anchor(key) {
  assert.equal(key.asymmetricKeyType, algorithm, "ML-DSA-87 is required");
  const der = key.export({ type: "spki", format: "der" });
  return { id: sha384(der), spki: der.toString("base64"), status: "active" };
}

export function prepareReleaseManifest(directory, publicKey, built) {
  const version = packageVersion(),
    filename = filenameFor(version);
  const bytes = readFileSync(join(directory, filename));
  assert.equal(built?.revision, revision(), "Archive build revision mismatch");
  assert.equal(
    built.sha384,
    sha384(bytes),
    "Archive differs from the build receipt",
  );
  const metadata = JSON.parse(
    execFileSync("tar", ["-xzOf", "-", "package/package.json"], {
      input: bytes,
      encoding: "utf8",
    }),
  );
  assert.equal(metadata.name, packageName);
  assert.equal(metadata.version, version);
  const manifest = {
    domain,
    package: packageName,
    version,
    revision: built.revision,
    filename,
    size: bytes.length,
    sha384: built.sha384,
    algorithm,
    signer: anchor(publicKey).id,
  };
  const raw = Buffer.from(JSON.stringify(manifest) + "\n");
  writeNew(join(directory, "manifest.json"), raw);
  return raw;
}

export function signArtifact(directory, privateKey, built) {
  const raw = prepareReleaseManifest(
    directory,
    createPublicKey(privateKey),
    built,
  );
  writeNew(join(directory, "manifest.sig"), sign(null, raw, privateKey));
}

function publicKeyFromSpki(spki) {
  return createPublicKey({
    key: Buffer.from(spki, "base64"),
    type: "spki",
    format: "der",
  });
}

function verifySignedManifest(directory, policy, signature) {
  assert.match(policy.revision, /^[a-f0-9]{40}$/);
  const filename = filenameFor(policy.version);
  const raw = readFileSync(join(directory, "manifest.json"));
  const manifest = JSON.parse(raw);
  assert.ok(Array.isArray(policy.signers), "Release trust is missing");
  const matches = policy.signers.filter(
    (entry) => entry.id === manifest.signer,
  );
  assert.ok(
    matches.length === 1 && matches[0].status === "active",
    "Release signer is unknown, revoked or ambiguous",
  );
  const key = publicKeyFromSpki(matches[0].spki);
  assert.equal(anchor(key).id, manifest.signer);
  assert.ok(
    verify(
      null,
      raw,
      key,
      signature ?? readFileSync(join(directory, "manifest.sig")),
    ),
    "Release signature refused",
  );
  assert.equal(manifest.domain, domain);
  assert.equal(manifest.algorithm, algorithm);
  assert.equal(manifest.package, packageName);
  assert.equal(
    manifest.revision,
    policy.revision,
    "Unapproved release revision",
  );
  assert.equal(manifest.version, policy.version, "Unapproved release version");
  assert.equal(manifest.filename, filename);
  const bytes = readFileSync(join(directory, filename));
  assert.equal(bytes.length, manifest.size, "Tarball length mismatch");
  assert.equal(sha384(bytes), manifest.sha384, "Tarball digest mismatch");
  return { manifest, bytes };
}

// Policy is supplied by the deployment environment, never loaded from the artifact directory.
export function verifyArtifact(directory, policy) {
  return verifySignedManifest(directory, policy);
}

export function attachReleaseSignature(directory, publicKey, signature) {
  assert.ok(
    Buffer.isBuffer(signature) && signature.length,
    "Release signature is required",
  );
  const { manifest } = verifySignedManifest(
    directory,
    {
      revision: revision(),
      version: packageVersion(),
      signers: [anchor(publicKey)],
    },
    signature,
  );
  writeNew(join(directory, "manifest.sig"), signature);
  return manifest;
}

async function getRegistryResponse(url, headers) {
  const response = await fetch(url, {
    headers,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  assert.ok(
    response.ok,
    "Public npm registry returned HTTP " + response.status + " for " + url,
  );
  return response;
}

function verifyRegistryDistribution(metadata, version, tarball) {
  assert.equal(metadata?.name, packageName, "Registry package mismatch");
  assert.equal(metadata.version, version, "Registry version mismatch");
  assert.equal(
    metadata.dist?.tarball,
    tarball,
    "Unexpected registry tarball location",
  );
  return metadata.dist;
}

export async function verifyRegistry(directory, policy, stagedDigest) {
  const { manifest } = verifyArtifact(directory, policy);
  assert.equal(
    manifest.revision,
    revision(),
    "Checkout does not match approved release",
  );
  assert.equal(
    manifest.sha384,
    stagedDigest,
    "Registry verification needs the exact digest accepted by staging",
  );

  const metadata = await (
    await getRegistryResponse(
      registryPackage + "/" + encodeURIComponent(manifest.version),
    )
  ).json();
  const tarball =
    registry +
    "/" +
    packageName +
    "/-/" +
    manifest.filename.replace("psavelis-", "");
  const distribution = verifyRegistryDistribution(
    metadata,
    manifest.version,
    tarball,
  );
  const bytes = Buffer.from(
    await (await getRegistryResponse(tarball)).arrayBuffer(),
  );
  assert.equal(
    bytes.length,
    manifest.size,
    "Registry tarball length differs from the signed manifest",
  );
  assert.equal(
    sha384(bytes),
    manifest.sha384,
    "Registry tarball differs from the signed manifest",
  );
  const integrity = sha512Integrity(bytes);
  assert.equal(
    distribution.integrity,
    integrity,
    "Registry SHA-512 integrity mismatch",
  );

  return { ...manifest, tarball, integrity };
}

async function readRegistryPackage() {
  const response = await getRegistryResponse(registryPackage, {
    Accept: "application/vnd.npm.install-v1+json",
  });
  const metadata = await response.json();
  assert.equal(metadata?.name, packageName, "Registry package mismatch");
  return metadata;
}

function registryTagVersion(metadata, tag) {
  const version = metadata["dist-tags"]?.[tag];
  assert.equal(
    typeof version,
    "string",
    "Public npm " + tag + " tag is unavailable",
  );
  return version;
}

function verifyRegistryTag(metadata, tag, release) {
  assert.equal(
    registryTagVersion(metadata, tag),
    release.version,
    "Public npm " + tag + " tag does not resolve to the verified release",
  );
  const distribution = verifyRegistryDistribution(
    metadata.versions?.[release.version],
    release.version,
    release.tarball,
  );
  assert.equal(
    distribution.integrity,
    release.integrity,
    "Public npm " + tag + " SHA-512 integrity mismatch",
  );
}

export async function verifyRegistryCandidate(directory, policy, stagedDigest) {
  const release = await verifyRegistry(directory, policy, stagedDigest);
  verifyRegistryTag(await readRegistryPackage(), candidateTag, release);
  return { ...release, tag: candidateTag };
}

async function authorizeRegistryWrite(expectedRevision) {
  const checkout = revision();
  assert.equal(
    checkout,
    expectedRevision,
    "SDK checkout changed after artifact verification",
  );
  await checkHostedReleaseSource(checkout);
}

function registryWriteEnvironment() {
  const environment = { ...process.env };
  delete environment.GH_TOKEN;
  delete environment.GITHUB_TOKEN;
  return environment;
}

async function addLatestTag(version, approvedRevision) {
  await authorizeRegistryWrite(approvedRevision);
  const directory = mkdtempSync(join(tmpdir(), ".sdk-npm-promote-"));
  try {
    run(
      "npm",
      [
        "dist-tag",
        "add",
        packageName + "@" + version,
        "latest",
        "--registry=" + registry,
      ],
      directory,
      {
        stdio: ["ignore", "ignore", "inherit"],
        env: registryWriteEnvironment(),
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function promoteLatest(
  directory,
  policy,
  stagedDigest,
  expectedLatest,
  setLatest = addLatestTag,
) {
  assert.ok(
    expectedLatest,
    "Pin the currently approved latest npm version before promotion",
  );
  filenameFor(expectedLatest);
  const receipt = await verifyRegistry(directory, policy, stagedDigest);
  const before = await readRegistryPackage();
  const previousLatest = registryTagVersion(before, "latest");
  if (previousLatest !== receipt.version) {
    assert.equal(
      previousLatest,
      expectedLatest,
      "Public npm latest tag changed since release approval",
    );
    verifyRegistryTag(before, candidateTag, receipt);
    await setLatest(receipt.version, receipt.revision);
  }
  verifyRegistryTag(
    previousLatest === receipt.version ? before : await readRegistryPackage(),
    "latest",
    receipt,
  );
  return { ...receipt, previousLatest, latest: receipt.version };
}

function packageFiles(root, installed = false) {
  const files = new Map();
  function scan(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      // The app's dependencies may be physically nested below the installed SDK.
      if (directory === root && entry.name === "node_modules") {
        assert.ok(
          installed && entry.isDirectory(),
          "Unexpected SDK dependency directory",
        );
        continue;
      }
      const path = join(directory, entry.name);
      const name = relative(root, path);
      if (entry.isDirectory()) scan(path);
      else {
        assert.ok(
          entry.isFile(),
          "SDK package entry must be a regular file: " + name,
        );
        files.set(name, sha384(readFileSync(path)));
      }
    }
  }
  scan(root);
  return files;
}

function findProviderPath(boundary, importer, name, exists) {
  assert.match(name, /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
  for (let directory = importer; ; directory = dirname(directory)) {
    if (basename(directory) !== "node_modules") {
      const candidate = join(directory, "node_modules", name);
      if (exists(candidate)) return candidate;
    }
    if (directory === boundary) return;
  }
}

function providerPath(boundary, importer, name, exists) {
  const path = findProviderPath(boundary, importer, name, exists);
  assert.ok(path, "Missing SDK cryptographic provider: " + name);
  return path;
}

function filesSha384(files) {
  return sha384(
    JSON.stringify(
      [...files.keys()]
        .sort()
        .map((file) => [file.split(sep).join("/"), files.get(file)]),
    ),
  );
}

function readLockedProvider(dependency, locked, scratch) {
  // npm aliases resolve under the dependency name but retain the registry identity.
  const { name = dependency, version, integrity, resolved } = locked;
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(new URL(resolved).origin, registry);
  const target = mkdtempSync(join(scratch, "provider-"));
  const [packed] = JSON.parse(
    run(
      "npm",
      ["pack", "--offline", "--ignore-scripts", "--json", resolved],
      target,
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ),
  );
  assert.equal(packed.name, name);
  assert.equal(packed.version, version);
  assert.equal(packed.filename, basename(packed.filename));
  const bytes = readFileSync(join(target, packed.filename));
  assert.equal(
    sha512Integrity(bytes),
    integrity,
    "Provider archive differs from source lock: " + name,
  );
  // npm strips the archive's outer directory, which need not be named package.
  const unpacked = join(target, "unpacked");
  mkdirSync(unpacked);
  run(
    "tar",
    ["-xzf", "-", "--no-same-owner", "--strip-components=1", "-C", unpacked],
    target,
    { input: bytes, stdio: ["pipe", "ignore", "inherit"] },
  );
  const digest = filesSha384(packageFiles(unpacked));
  return {
    receipt: { name, version, integrity, filesSha384: digest },
    metadata: readJson(join(unpacked, "package.json")),
  };
}

function collectProviderInventory(buildRevision) {
  const lock = JSON.parse(
    fromCommit(buildRevision, "package-lock.json"),
  ).packages;
  const metadata = JSON.parse(
    fromCommit(buildRevision, sdkWorkspace + "/package.json"),
  );
  const packages = {};
  const scratch = mkdtempSync(join(tmpdir(), ".sdk-provider-archives-"));
  function collect(importer, name) {
    const path = providerPath(
      ".",
      importer,
      name,
      (candidate) => lock[candidate],
    );
    if (Object.hasOwn(packages, path)) return path;

    const { receipt } = readLockedProvider(name, lock[path], scratch);
    const record = { ...receipt, dependencies: [] };
    packages[path] = record;
    record.dependencies = Object.keys(lock[path].dependencies ?? {})
      .sort()
      .map((child) => collect(path, child));
    return path;
  }

  try {
    const dependencies = metadata.dependencies ?? {};
    const entrypoints = Object.fromEntries(
      Object.keys(dependencies)
        .sort()
        .map((name) => {
          const entrypoint = collect(sdkWorkspace, name);
          assert.equal(
            dependencies[name],
            packages[entrypoint].version,
            "The SDK must declare the locked runtime dependency version: " +
              name,
          );
          return [name, entrypoint];
        }),
    );
    return { version: 2, entrypoints, packages };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function verifyInstalledProvider(location, path, approved) {
  assert.equal(
    realpathSync(location),
    location,
    "SDK provider must be a physical package copy: " + path,
  );
  const files = packageFiles(location, true);
  assert.ok(
    files.has("package.json"),
    "SDK provider manifest missing: " + path,
  );
  const { name, version } = readJson(join(location, "package.json"));
  assert.equal(
    name,
    approved.name,
    "Installed SDK provider identity differs: " + path,
  );
  assert.equal(
    version,
    approved.version,
    "Installed SDK provider version differs: " + path,
  );
  const digest = filesSha384(files);
  assert.equal(
    digest,
    approved.filesSha384,
    "Installed SDK provider files differ: " + path,
  );
  return {
    path,
    name,
    version,
    integrity: approved.integrity,
    filesSha384: digest,
  };
}

function verifyProviders(cwd, sdk, inventory) {
  const verified = new Map();
  function check(importer, id) {
    const approved = inventory.packages[id];
    assert.ok(approved, "Missing provider entry in signed SDK inventory");
    const location = providerPath(cwd, importer, approved.name, (candidate) =>
      lstatSync(candidate, { throwIfNoEntry: false }),
    );
    const path = relative(cwd, location).split(sep).join("/");
    const prior = verified.get(path);
    if (prior) {
      assert.equal(
        prior.integrity,
        approved.integrity,
        "SDK provider has inconsistent approvals: " + path,
      );
      return;
    }
    verified.set(path, verifyInstalledProvider(location, path, approved));
    for (const child of approved.dependencies) check(location, child);
  }
  for (const entrypoint of Object.values(inventory.entrypoints))
    check(sdk, entrypoint);
  return [...verified.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function verifyOptionalProviders(cwd, sdk, peers, lock, archives, scratch) {
  const verified = new Map();
  const visited = new Set();
  const missingOptional = new Map();

  function check(importer, sourceImporter, name, optional = false) {
    const location = findProviderPath(cwd, importer, name, (candidate) =>
      lstatSync(candidate, { throwIfNoEntry: false }),
    );
    if (!location) {
      const path = relative(cwd, importer).split(sep).join("/");
      assert.ok(
        optional,
        "Missing selected SDK provider dependency: " + path + " -> " + name,
      );
      missingOptional.set(path + ":" + name, { importer: path, name });
      return;
    }

    const sourcePath = findProviderPath(
      ".",
      sourceImporter,
      name,
      (candidate) => Object.hasOwn(lock, candidate),
    );
    assert.ok(
      sourcePath && lock[sourcePath].version && lock[sourcePath].integrity,
      "Selected SDK provider dependency is absent from the approved lock: " +
        name,
    );
    const path = relative(cwd, location).split(sep).join("/");
    const key = path + ":" + sourcePath;
    if (visited.has(key)) return;
    visited.add(key);

    if (!archives.has(sourcePath))
      archives.set(
        sourcePath,
        readLockedProvider(name, lock[sourcePath], scratch),
      );
    const { receipt, metadata } = archives.get(sourcePath);
    const prior = verified.get(path);
    if (prior) {
      assert.equal(
        prior.integrity,
        receipt.integrity,
        "SDK provider has inconsistent approvals: " + path,
      );
    } else {
      verified.set(path, verifyInstalledProvider(location, path, receipt));
    }

    const edges = new Map();
    for (const peer of Object.keys(metadata.peerDependencies ?? {}))
      edges.set(peer, metadata.peerDependenciesMeta?.[peer]?.optional === true);
    for (const child of Object.keys(metadata.dependencies ?? {}))
      edges.set(child, false);
    for (const child of Object.keys(metadata.optionalDependencies ?? {}))
      edges.set(child, true);
    for (const [child, optional] of [...edges].sort(([a], [b]) =>
      a.localeCompare(b),
    ))
      check(location, sourcePath, child, optional);
  }

  for (const name of peers) check(sdk, sdkWorkspace, name);
  return {
    entrypoints: peers,
    packages: [...verified.values()].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
    missingOptional: [...missingOptional.values()].sort(
      (a, b) =>
        a.importer.localeCompare(b.importer) || a.name.localeCompare(b.name),
    ),
  };
}

function installedSdkCopies(consumer, manifest, bytes, optionalPeers = []) {
  const cwd = realpathSync(consumer);
  const installations = [];
  const visited = new Set();

  function scan(directory, scoped = false) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    assert.ok(
      stat.isDirectory(),
      "Consumer node_modules and scope directories must be physical: " +
        relative(cwd, directory),
    );

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

      const location = join(directory, entry.name);
      if (!scoped && entry.name.startsWith("@")) {
        scan(location, true);
        continue;
      }

      const actual = realpathSync(location);
      const target = relative(cwd, actual);
      assert.ok(
        target &&
          target !== ".." &&
          !target.startsWith(".." + sep) &&
          !isAbsolute(target),
        "Consumer package tree extends outside the supplied directory",
      );

      const manifestPath = join(actual, "package.json");
      const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false });
      assert.ok(
        !manifestStat || manifestStat.isFile(),
        "Consumer package manifest must be a regular file: " + target,
      );
      const metadata = manifestStat ? readJson(manifestPath) : undefined;
      const path = relative(cwd, location).split(sep).join("/");
      if (
        metadata?.name === packageName ||
        ("/" + path).endsWith("/node_modules/" + packageName)
      ) {
        assert.equal(
          actual,
          location,
          "Installed SDK must be a physical package copy: " + path,
        );
        assert.equal(
          metadata?.name,
          packageName,
          "Installed SDK package identity differs: " + path,
        );
        assert.equal(
          metadata.version,
          manifest.version,
          "Installed SDK version differs from approved release: " + path,
        );
        installations.push({ actual, path, version: metadata.version });
      }

      // npm workspaces and local npm links may share a physical package directory.
      if (visited.has(actual)) continue;
      visited.add(actual);
      scan(join(actual, "node_modules"));
    }
  }

  scan(join(cwd, "node_modules"));
  assert.ok(
    installations.length,
    "No installed SDK found in the consumer package tree",
  );

  const scratch = mkdtempSync(join(tmpdir(), ".sdk-compare-"));
  try {
    run("tar", ["-xzf", "-", "--no-same-owner", "-C", scratch], cwd, {
      input: bytes,
      stdio: ["pipe", "ignore", "inherit"],
    });
    const source = join(scratch, "package");
    const expected = packageFiles(source);
    const metadata = readJson(join(source, "package.json"));
    assert.ok(
      Array.isArray(optionalPeers),
      "Pass optional SDK peers as an array",
    );
    const peers = [...new Set(optionalPeers)].sort();
    for (const name of peers)
      assert.ok(
        typeof name === "string" &&
          Object.hasOwn(metadata.peerDependencies ?? {}, name) &&
          metadata.peerDependenciesMeta?.[name]?.optional === true,
        "Select a declared optional SDK peer: " + name,
      );
    const lock = peers.length
      ? JSON.parse(fromCommit(manifest.revision, "package-lock.json")).packages
      : undefined;
    const archives = new Map();
    const dependencies = Object.entries(metadata.dependencies ?? {});
    let inventory;
    if (dependencies.length) {
      assert.ok(
        expected.has(providerInventoryFile),
        "Signed SDK provider inventory required",
      );
      inventory = readJson(join(source, providerInventoryFile));
      assert.equal(inventory.version, 2, "Unsupported SDK provider inventory");
      assert.deepEqual(
        Object.keys(inventory.entrypoints ?? {}).sort(),
        dependencies.map(([name]) => name).sort(),
        "Signed SDK provider inventory must cover all required runtime dependencies",
      );
      for (const [name, version] of dependencies) {
        const approved = inventory.packages[inventory.entrypoints[name]];
        assert.ok(
          approved?.name === name && approved.version === version,
          "Signed provider inventory does not match the SDK dependency: " +
            name,
        );
      }
    }
    for (const installation of installations) {
      const { actual, path } = installation;
      const observed = packageFiles(actual, true);
      assert.equal(
        observed.size,
        expected.size,
        "Installed SDK file set differs: " + path,
      );
      for (const [file, digest] of expected)
        assert.equal(
          observed.get(file),
          digest,
          "Installed SDK file differs: " + join(path, file),
        );
      if (inventory)
        installation.providers = verifyProviders(cwd, actual, inventory);
      if (lock)
        installation.optionalProviders = verifyOptionalProviders(
          cwd,
          actual,
          peers,
          lock,
          archives,
          scratch,
        );
    }
    return installations
      .map(({ path, version, providers, optionalProviders }) => ({
        path,
        version,
        files: expected.size,
        ...(providers && { providers }),
        ...(optionalProviders && { optionalProviders }),
      }))
      .sort((a, b) => a.path.localeCompare(b.path));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function verifyInstalledSdk(
  directory,
  policy,
  stagedDigest,
  consumer,
  { optionalPeers = [] } = {},
) {
  assert.ok(consumer, "Pass the installed application directory");
  const { manifest, bytes } = verifyArtifact(directory, policy);
  assert.equal(
    manifest.revision,
    revision(),
    "Checkout does not match approved release",
  );
  assert.equal(
    manifest.sha384,
    stagedDigest,
    "Installed verification needs the exact digest accepted by staging",
  );
  return {
    ...manifest,
    integrity: sha512Integrity(bytes),
    installations: installedSdkCopies(consumer, manifest, bytes, optionalPeers),
  };
}

function fromCommit(revision, path) {
  return execFileSync("git", ["show", revision + ":" + path], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function verifyConsumerLock(directory, sourceLock) {
  const installed = readJson(join(directory, "package-lock.json")).packages;
  const pinned = new Set(
    Object.entries(sourceLock)
      .filter(([, pkg]) => pkg.integrity)
      .map(([path, pkg]) =>
        [path.split("node_modules/").at(-1), pkg.version, pkg.integrity].join(
          ":",
        ),
      ),
  );
  for (const [path, pkg] of Object.entries(installed)) {
    if (path === "" || path === "node_modules/" + packageName) continue;
    const name = path.split("node_modules/").at(-1);
    assert.ok(
      pkg.integrity && pinned.has([name, pkg.version, pkg.integrity].join(":")),
      "Consumer dependency differs from source lock: " + path,
    );
  }
  return installed;
}

function installSdk(directory, manifest, bytes) {
  const sourceLock = JSON.parse(
    fromCommit(manifest.revision, "package-lock.json"),
  ).packages;
  const { dependencies } = JSON.parse(
    fromCommit(
      manifest.revision,
      "packages/enterprise-blockchain/package.json",
    ),
  );
  const overrides = Object.fromEntries(
    Object.keys(dependencies).map((name) => [
      name,
      sourceLock["node_modules/" + name].version,
    ]),
  );
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name: "staging-sdk-consumer",
      private: true,
      type: "module",
      overrides,
    }),
  );
  run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "./" + manifest.filename,
    ],
    directory,
  );
  verifyConsumerLock(directory, sourceLock);
  installedSdkCopies(directory, manifest, bytes);
  // The operator entry points come from the Git objects pinned by the signed release.
  for (const name of ["index", "staging"]) {
    const source = fromCommit(
      manifest.revision,
      "examples/quantum-safe-payment/" + name + ".ts",
    );
    writeNew(
      join(directory, name === "index" ? "payment.js" : name + ".js"),
      stripTypeScriptTypes(source, { mode: "transform" }),
    );
  }
  run(
    process.execPath,
    ["--input-type=module", "-e", "import './staging.js'"],
    directory,
  );
}

function exerciseConnectorConsumers(directory, manifest) {
  const sourceLock = JSON.parse(
    fromCommit(manifest.revision, "package-lock.json"),
  ).packages;
  const check = fromCommit(
    manifest.revision,
    "examples/quantum-safe-payment/connector-scope-check.mjs",
  );
  const archive = join(directory, manifest.filename);
  const bytes = readFileSync(archive);
  const telemetry = [
    "@opentelemetry/api",
    "@opentelemetry/semantic-conventions",
  ];
  const peers = {
    fabric: [...telemetry, "@hyperledger/fabric-gateway", "@grpc/grpc-js"],
    besu: [...telemetry, "ethers"],
    corda: telemetry,
  };
  const registryPackages = Object.fromEntries(
    Object.entries(sourceLock).filter(
      ([path, entry]) => path.startsWith("node_modules/") && !entry.link,
    ),
  );
  const scratch = mkdtempSync(join(tmpdir(), ".sdk-connector-consumers-"));
  try {
    for (const [connector, packages] of Object.entries(peers)) {
      const consumer = join(scratch, connector);
      mkdirSync(consumer);
      const dependencies = Object.fromEntries(
        packages.map((name) => [
          name,
          sourceLock["node_modules/" + name].version,
        ]),
      );
      const consumerPackage = {
        name: "sdk-connector-consumer",
        private: true,
        type: "module",
        dependencies: { [packageName]: "file:" + archive, ...dependencies },
      };
      writeFileSync(
        join(consumer, "package.json"),
        JSON.stringify(consumerPackage),
      );
      writeFileSync(
        join(consumer, "package-lock.json"),
        JSON.stringify({
          name: consumerPackage.name,
          lockfileVersion: 3,
          requires: true,
          packages: {
            "": {
              name: consumerPackage.name,
              dependencies: consumerPackage.dependencies,
            },
            ...registryPackages,
          },
        }),
      );
      const installOptions = [
        "--registry=" + registry,
        "--omit=dev",
        "--omit=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ];
      run(
        "npm",
        ["install", "--package-lock-only", ...installOptions],
        consumer,
      );
      const installed = verifyConsumerLock(consumer, sourceLock);
      run("npm", ["ci", ...installOptions], consumer);
      installedSdkCopies(consumer, manifest, bytes, packages);
      for (const name of packages) {
        const location = "node_modules/" + name;
        assert.equal(installed[location]?.version, dependencies[name]);
        assert.equal(
          installed[location]?.integrity,
          sourceLock[location].integrity,
        );
      }
      writeNew(join(consumer, "connector-scope-check.mjs"), check);
      run(
        process.execPath,
        ["connector-scope-check.mjs", connector],
        consumer,
        {
          env: { ...process.env, NODE_PATH: "" },
        },
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function exerciseStage(directory, manifest) {
  exerciseConnectorConsumers(directory, manifest);
  const fixture = join(directory, "checks");
  const paths = [
    "scripts/approve-payment-crl.mjs",
    "tests/staging-payment.e2e.ts",
    "tests/staging-recovery.test.ts",
    "tests/stark-ledger-authorization.test.ts",
    "tests/stark-legacy-boundary.test.ts",
    "tests/p2mr-authority.test.ts",
    "tests/strict-legacy-custody.test.ts",
    "tests/fixtures/staging-fixture-sdk.ts",
    "tests/fixtures/staging-custody-fixture.ts",
    "tests/fixtures/test-bank-agent.ts",
    "examples/hybrid-kem-settlement/test-payment-hops.mjs",
    "examples/hybrid-kem-settlement/test-certificate-authority.mjs",
    "examples/kyber-kem-key-exchange/consumer-check.mjs",
    ...[
      "index.ts",
      "local-demo.ts",
      "officer.ts",
      "staging.ts",
      "staging-transport-check.mjs",
    ].map((name) => "examples/quantum-safe-payment/" + name),
  ];
  for (const path of paths) {
    const dest = join(fixture, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeNew(dest, fromCommit(manifest.revision, path));
  }
  // The primitive fixture reads its adjacent lock to log the two installed versions.
  writeNew(
    join(fixture, "examples/kyber-kem-key-exchange/package-lock.json"),
    readFileSync(join(directory, "package-lock.json")),
  );
  run(
    process.execPath,
    ["examples/kyber-kem-key-exchange/consumer-check.mjs"],
    fixture,
  );
  const env = {
    ...process.env,
    NODE_ENV: "test",
    PAYMENT_PACKED_SDK: "1",
    PAYMENT_TEST_TSX: import.meta.resolve("tsx"),
    PAYMENT_TEST_ENTRY: join(directory, "payment.js"),
  };
  run(
    process.execPath,
    ["examples/quantum-safe-payment/staging-transport-check.mjs"],
    fixture,
    { env },
  );
  for (const profile of ["commercial", "cnsa-2.0"])
    run(
      process.execPath,
      ["examples/quantum-safe-payment/index.ts", "--profile=" + profile],
      fixture,
      { env },
    );
  run(
    process.execPath,
    [
      "--import",
      env.PAYMENT_TEST_TSX,
      "--test",
      "tests/staging-payment.e2e.ts",
      "tests/staging-recovery.test.ts",
      "tests/stark-ledger-authorization.test.ts",
      "tests/stark-legacy-boundary.test.ts",
      "tests/p2mr-authority.test.ts",
      "tests/strict-legacy-custody.test.ts",
    ],
    fixture,
    { env },
  );
}

export async function stageOrPromote(
  operation,
  directory,
  policy,
  stagedDigest,
  destination,
) {
  assert.ok(
    ["stage", "install", "publish-candidate", "dry-run"].includes(operation),
  );
  const { manifest, bytes } = verifyArtifact(directory, policy);
  assert.equal(
    manifest.revision,
    revision(),
    "Checkout does not match approved release",
  );
  if (operation !== "stage")
    assert.equal(
      manifest.sha384,
      stagedDigest,
      "Promotion or installation needs the exact digest accepted by staging",
    );
  if (operation === "install")
    assert.ok(destination, "Pass a new deployment directory");
  const staging = operation === "stage" || operation === "install";
  const isolated = mkdtempSync(
    join(
      operation === "install" ? dirname(resolve(destination)) : tmpdir(),
      ".verified-sdk-",
    ),
  );
  try {
    const archive = join(isolated, manifest.filename);
    writeNew(archive, bytes);
    if (staging) {
      installSdk(isolated, manifest, bytes);
      if (operation === "stage") exerciseStage(isolated, manifest);
      else {
        writeNew(
          join(isolated, "installed-release.json"),
          JSON.stringify(manifest, null, 2) + "\n",
        );
        // Reserve a new destination only after all validation. Rename the complete
        // installation over our empty reservation on the same POSIX filesystem.
        mkdirSync(destination, { mode: 0o700 });
        try {
          renameSync(isolated, destination);
        } catch (error) {
          rmdirSync(destination);
          throw error;
        }
      }
    } else {
      if (operation === "publish-candidate")
        await authorizeRegistryWrite(manifest.revision);
      run(
        "npm",
        [
          "publish",
          archive,
          "--ignore-scripts",
          "--access",
          "public",
          "--registry=" + registry,
          "--tag=" + candidateTag,
          ...(operation === "dry-run" ? ["--dry-run"] : []),
        ],
        isolated,
        { env: registryWriteEnvironment() },
      );
    }
    console.log(JSON.stringify({ operation, ...manifest }));
    return manifest.sha384;
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

async function main() {
  const [op, dir, destination, ...options] = process.argv.slice(2);
  assert.ok(dir, "Pass an SDK artifact directory");
  const directory = resolve(dir);
  if (op === "pack") {
    const receipt = pack(directory);
    console.log(JSON.stringify(receipt));
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        "revision=" + receipt.revision + "\nsha384=" + receipt.sha384 + "\n",
      );
    return;
  }
  if (op === "prepare-signing" || op === "attach-signature") {
    assert.ok(
      process.env.SDK_RELEASE_SIGNER_SPKI,
      "Provision the enrolled release signer public key",
    );
    const publicKey = publicKeyFromSpki(process.env.SDK_RELEASE_SIGNER_SPKI);
    if (op === "prepare-signing") {
      const raw = prepareReleaseManifest(directory, publicKey, {
        revision: process.env.SDK_BUILT_REVISION,
        sha384: process.env.SDK_BUILT_SHA384,
      });
      process.stdout.write(raw);
      return;
    }
    const encoded = process.env.SDK_RELEASE_SIGNATURE_BASE64;
    assert.ok(encoded, "Supply the detached release signature");
    const signature = Buffer.from(encoded, "base64");
    assert.equal(
      signature.toString("base64"),
      encoded,
      "Use a single canonical Base64 release signature",
    );
    return attachReleaseSignature(directory, publicKey, signature);
  }
  if (op === "sign")
    return signArtifact(
      directory,
      createPrivateKey(process.env.SDK_RELEASE_PRIVATE_KEY_PEM || ""),
      {
        revision: process.env.SDK_BUILT_REVISION,
        sha384: process.env.SDK_BUILT_SHA384,
      },
    );
  assert.ok(
    [
      "stage",
      "install",
      "publish-candidate",
      "promote",
      "dry-run",
      "verify-registry",
      "verify-candidate",
      "verify-installed",
    ].includes(op),
    "Unknown release operation",
  );
  assert.ok(
    process.env.SDK_RELEASE_POLICY,
    "Provision the release trust policy independently",
  );
  const policy = JSON.parse(process.env.SDK_RELEASE_POLICY);
  if (op === "verify-installed") {
    const { values } = parseArgs({
      args: options,
      options: { "optional-peer": { type: "string", multiple: true } },
    });
    const receipt = verifyInstalledSdk(
      directory,
      policy,
      process.env.SDK_STAGED_SHA384,
      destination,
      { optionalPeers: values["optional-peer"] },
    );
    console.log(JSON.stringify({ operation: op, ...receipt }));
    return;
  }
  if (op === "verify-registry" || op === "verify-candidate") {
    const verify =
      op === "verify-candidate" ? verifyRegistryCandidate : verifyRegistry;
    const receipt = await verify(
      directory,
      policy,
      process.env.SDK_STAGED_SHA384,
    );
    console.log(JSON.stringify({ operation: op, ...receipt }));
    return;
  }
  if (op === "promote")
    return promoteLatest(
      directory,
      policy,
      process.env.SDK_STAGED_SHA384,
      process.env.SDK_EXPECTED_LATEST,
    ).then((receipt) =>
      console.log(JSON.stringify({ operation: op, ...receipt })),
    );
  const digest = await stageOrPromote(
    op,
    directory,
    policy,
    process.env.SDK_STAGED_SHA384,
    destination,
  );
  if (op === "stage" && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "sha384=" + digest + "\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await main();
