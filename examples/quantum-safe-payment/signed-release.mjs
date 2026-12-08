import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  anchor,
  attachReleaseSignature,
  pack,
  packageVersion,
  revision,
  prepareReleaseManifest,
  stageOrPromote,
} from "../../scripts/sdk-release.mjs";

// Rehearse the detached signing handoff with a temporary local test key.
const scratch = mkdtempSync(join(tmpdir(), "sdk-release-dry-run-"));
const retained = process.argv[2] ? resolve(process.argv[2]) : undefined;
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
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
