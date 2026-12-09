import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  anchor,
  attachReleaseSignature,
  pack,
  packageVersion,
  revision,
  prepareReleaseManifest,
  stageOrPromote,
  verifyArtifact,
} from "../../scripts/sdk-release.mjs";

// Rehearse the detached signing handoff with a temporary local test key.
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "signing-only": { type: "boolean" } },
});
assert.ok(positionals.length <= 1, "Supply at most one output directory");
const retained = positionals[0] ? resolve(positionals[0]) : undefined;
const scratch = mkdtempSync(join(tmpdir(), "sdk-release-dry-run-"));
try {
  if (retained) mkdirSync(retained);
  const directory = join(retained ?? scratch, "artifact");
  const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-87");
  const policy = {
    version: packageVersion(),
    revision: revision(),
    signers: [anchor(publicKey)],
  };
  const policyFile = join(retained ?? scratch, "local-test-policy.json");
  writeFileSync(policyFile, JSON.stringify(policy, null, 2) + "\n", {
    flag: "wx",
  });
  const built = pack(directory);
  const manifest = prepareReleaseManifest(directory, publicKey, built);
  attachReleaseSignature(
    directory,
    publicKey,
    sign(null, manifest, privateKey),
  );
  if (values["signing-only"]) {
    const { manifest } = verifyArtifact(directory, policy);
    const receipt = JSON.stringify({
      operation: "signing-rehearsal",
      revision: manifest.revision,
      version: manifest.version,
      sha384: manifest.sha384,
      algorithm: manifest.algorithm,
      signer: manifest.signer,
      signerScope: "ephemeral-test",
    });
    if (retained)
      writeFileSync(join(retained, "signing-rehearsal.json"), receipt + "\n", {
        flag: "wx",
      });
    console.log(receipt);
  } else {
    const stagedDigest = await stageOrPromote("stage", directory, policy);
    await stageOrPromote(
      "install",
      directory,
      policy,
      stagedDigest,
      join(retained ?? scratch, "deployment"),
    );
    // PR acceptance can rehearse a previously published source version. Only the
    // final simulated publication uses an empty offline cache in that fixture.
    if (process.env.SDK_TEST_OFFLINE_PROMOTION === "1") {
      process.env.npm_config_offline = "true";
      process.env.npm_config_cache = join(scratch, "simulated-registry-cache");
    }
    await stageOrPromote("dry-run", directory, policy, stagedDigest);
    if (retained)
      console.log(
        "Retained signed artifact and local public test policy in",
        retained,
      );
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
