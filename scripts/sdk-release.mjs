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
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const packageName = "@psavelis/enterprise-blockchain";
const algorithm = "ml-dsa-87";
const domain = "enterprise-blockchain:sdk-release/v2";
const sha384 = (bytes) => createHash("sha384").update(bytes).digest("hex");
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
  mkdirSync(directory);
  run("npm", ["run", "prepublishOnly", "-w", packageName]);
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
}

export function anchor(key) {
  assert.equal(key.asymmetricKeyType, algorithm, "ML-DSA-87 is required");
  const der = key.export({ type: "spki", format: "der" });
  return { id: sha384(der), spki: der.toString("base64"), status: "active" };
}

export function signArtifact(directory, privateKey) {
  const version = packageVersion(),
    filename = filenameFor(version);
  const bytes = readFileSync(join(directory, filename));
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
    revision: revision(),
    filename,
    size: bytes.length,
    sha384: sha384(bytes),
    algorithm,
    signer: anchor(createPublicKey(privateKey)).id,
  };
  const raw = Buffer.from(JSON.stringify(manifest) + "\n");
  writeNew(join(directory, "manifest.json"), raw);
  writeNew(join(directory, "manifest.sig"), sign(null, raw, privateKey));
}

// Policy is supplied by the deployment environment, never loaded from the artifact directory.
export function verifyArtifact(directory, policy) {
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
  const key = createPublicKey({
    key: Buffer.from(matches[0].spki, "base64"),
    type: "spki",
    format: "der",
  });
  assert.equal(anchor(key).id, manifest.signer);
  assert.ok(
    verify(null, raw, key, readFileSync(join(directory, "manifest.sig"))),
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

export function stageOrPromote(operation, directory, policy, stagedDigest) {
  const { manifest, bytes } = verifyArtifact(directory, policy);
  // Execute verifier and consumer fixtures from the release being evaluated.
  assert.equal(
    manifest.revision,
    revision(),
    "Checkout does not match approved release",
  );
  if (operation !== "stage")
    assert.equal(
      manifest.sha384,
      stagedDigest,
      "Promotion needs the exact digest accepted by staging",
    );
  const isolated = mkdtempSync(join(tmpdir(), "verified-sdk-"));
  try {
    const archive = join(isolated, manifest.filename);
    writeNew(archive, bytes);
    if (operation === "stage") {
      const sourceLock = readJson(join(root, "package-lock.json")).packages;
      const dependencies = readJson(
        join(root, "packages/enterprise-blockchain/package.json"),
      ).dependencies;
      const overrides = Object.fromEntries(
        Object.keys(dependencies).map((name) => [
          name,
          sourceLock["node_modules/" + name].version,
        ]),
      );
      writeFileSync(
        join(isolated, "package.json"),
        JSON.stringify({
          name: "staging-sdk-consumer",
          overrides,
          private: true,
          type: "module",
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
        isolated,
      );
      const installed = readJson(join(isolated, "package-lock.json")).packages;
      const pinned = new Set(
        Object.entries(sourceLock)
          .filter(([, pkg]) => pkg.integrity)
          .map(([path, pkg]) =>
            [
              path.split("node_modules/").at(-1),
              pkg.version,
              pkg.integrity,
            ].join(":"),
          ),
      );
      for (const [path, pkg] of Object.entries(installed)) {
        if (path === "" || path === "node_modules/" + packageName) continue;
        const name = path.split("node_modules/").at(-1);
        assert.ok(
          pkg.integrity &&
            pinned.has([name, pkg.version, pkg.integrity].join(":")),
          "Consumer dependency differs from source lock: " + path,
        );
      }
      copyFileSync(
        join(root, "examples/kyber-kem-key-exchange/consumer-check.mjs"),
        join(isolated, "consumer-check.mjs"),
      );
      run(process.execPath, ["consumer-check.mjs"], isolated);
      for (const name of ["index.ts", "officer.ts", "local-demo.ts"])
        copyFileSync(
          join(root, "examples/quantum-safe-payment", name),
          join(isolated, name),
        );
      for (const profile of ["commercial", "cnsa-2.0"])
        run(process.execPath, ["index.ts", "--profile=" + profile], isolated, {
          env: { ...process.env, PAYMENT_PACKED_SDK: "1" },
        });
    } else {
      assert.ok(["dry-run", "promote"].includes(operation));
      run(
        "npm",
        [
          "publish",
          archive,
          "--ignore-scripts",
          "--access",
          "public",
          "--registry=https://registry.npmjs.org",
          ...(operation === "dry-run" ? ["--dry-run"] : []),
        ],
        isolated,
      );
    }
    console.log(JSON.stringify({ operation, ...manifest }));
    return manifest.sha384;
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

function main() {
  const [op, dir] = process.argv.slice(2);
  assert.ok(dir, "Pass an SDK artifact directory");
  const directory = resolve(dir);
  if (op === "pack") return pack(directory);
  if (op === "sign")
    return signArtifact(
      directory,
      createPrivateKey(process.env.SDK_RELEASE_PRIVATE_KEY_PEM || ""),
    );
  assert.ok(
    ["stage", "promote", "dry-run"].includes(op),
    "Unknown release operation",
  );
  assert.ok(
    process.env.SDK_RELEASE_POLICY,
    "Provision the release trust policy independently",
  );
  const digest = stageOrPromote(
    op,
    directory,
    JSON.parse(process.env.SDK_RELEASE_POLICY),
    process.env.SDK_STAGED_SHA384,
  );
  if (op === "stage" && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "sha384=" + digest + "\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main();
