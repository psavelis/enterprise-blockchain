# SDK staging and promotion

The Publish Library workflow builds one tarball from the checked-out commit. The build job supplies its commit and SHA-384 digest through job outputs independent of the artifact transfer. The signing job checks both, reads the package name and version inside the archive and signs a v2 manifest containing the package, version, Git commit, filename, length and SHA-384 digest. The signer is identified by the SHA-384 fingerprint of its ML-DSA-87 SubjectPublicKeyInfo DER bytes. Staging and promotion each verify the detached signature and archive using their own release policy. Promotion also requires the digest output by the successful staging job.

## Provision the release environments

1. The repository maintainer protects the upstream default branch and creates the `sdk-release-signing`, `sdk-staging` and `sdk-promotion` GitHub environments. In each environment, enroll independent required reviewers, enable Prevent self-review, disable administrator bypass and restrict deployment to protected branches or a single Branch rule naming the default branch. Anyone able to change the workflow, its protected ref or the deployment policy controls the release boundary.
2. The release signer provisions the signing environment secret `SDK_RELEASE_PRIVATE_KEY_PEM` with an ML-DSA-87 PKCS#8 key. The job reads this software-accessible key in memory. A validated non-exportable release signer requires vendor integration and attestation. The promotion environment supplies its own `NPM_TOKEN` for a separately authorized publication.
3. The staging and promotion owners each provision their environment variable `SDK_RELEASE_POLICY` from the approved release record and their independently enrolled signer identities. Supply the full approved commit, the exact SDK version, and the signer roster. Replace the placeholders below. Retire a signer by changing its status to `revoked`. Retain only one entry per fingerprint. An unavailable policy, key mismatch or revoked signer blocks installation and promotion.
4. On each approved advance, update the two deployment policies and retain their change history. Pinning the precise revision blocks older signed releases, including a different build carrying the same version. Restrict policy writes and environment rollbacks to the release authority. For a registry release, assign an unpublished version before building.

```json
{
  "revision": "<approved 40-hex Git commit>",
  "version": "<SDK version>",
  "signers": [
    {
      "id": "<SHA-384 of SubjectPublicKeyInfo DER>",
      "spki": "<base64 SubjectPublicKeyInfo DER>",
      "status": "active"
    }
  ]
}
```

The workflow checks those settings through GitHub's read-only API before building and rechecks before signing, candidate publication and promotion. Save its configuration receipt with the GitHub job approvals for the release. You can also check the environment settings locally.

```sh
GITHUB_REPOSITORY=psavelis/enterprise-blockchain GITHUB_REF=refs/heads/main \
  node scripts/sdk-release-approvals.mjs
```

## Verify the registry copy before advancing the default tag

Dispatch Publish Library with the default dry run first. After review and release approval, use the approved revision on the upstream default branch and explicitly set `dry_run=false`. Pushing a tag alone does not start publication.

The publish job uploads the exact verified archive under the `release-candidate` dist-tag. An explicit version or candidate-tag install can see those public bytes. The default `latest` tag is advanced only after the read-only registry job succeeds. That job uses the staging trust policy without the npm publishing credential. It fetches the exact version from the public registry, verifies its SHA-512 integrity, and compares its bytes to the independently verified ML-DSA-87 manifest and the staging SHA-384 receipt. Retain the `sdk-registry-verification` artifact with the signed pack and deployment record. If the version is temporarily unavailable, rerun the registry verification job after the registry reports it. A persistent absence or any mismatch holds downstream rollout for investigation.

Set the `SDK_EXPECTED_LATEST` variable in the protected promotion environment to the current default version from the approved rollout record. The final job uses the independently provisioned promotion policy to recheck the public bytes, checks the approved predecessor, moves `latest`, and reads the tag back. Keep the registry and promotion receipts with the release record. Release workflows serialize their publication operations. Coordinate any other npm tag writers through the same release authority.

If candidate publication completed before the job reported success, recover the signed artifact and staging digest from that run. Verify the already published version and resume from the approved promotion step with the same revision and separate environment policy. If npm takes time to serve the new tag, rerun promotion after propagation. An already verified, correctly tagged version is accepted without moving the tag again.

An operator can rerun the check from the approved revision with the independently provisioned `SDK_RELEASE_POLICY` and `SDK_STAGED_SHA384` recorded by staging.

```sh
node scripts/sdk-release.mjs verify-registry /path/to/signed-artifact
```

## Exercise a local dry run

Use a clean committed checkout, Node 24.18.0, npm and tar. Install the locked build dependencies with `npm ci`. The following commands run the trust regression checks, build and pack once, sign with a temporary local ML-DSA-87 key, install in a fresh consumer, run the cross-provider vectors, both payment profiles, plaintext and authenticated encrypted backup recovery, key rotation, enrolled-ledger authorization and simulated device-attestation checks from the installed SDK, then simulate npm publication from the identical bytes. Use a new output directory outside the checkout.

```sh
node --test tests/release/*.test.mjs
npm run example:cnsa-payment-release -- /tmp/sdk-release-evidence
```

The `artifact/` subdirectory holds the tarball, `manifest.json` and `manifest.sig`. Its sibling `deployment/` holds the installed SDK, operator entry points, lockfile and installed release receipt. The sibling `local-test-policy.json` contains the public test key and exact approved revision. This policy demonstrates local continuity only. Hosted deployments provision their policies through the protected environment. To independently repeat installation against an operator-enrolled policy, supply `SDK_RELEASE_POLICY` in the installer's process environment and run `node scripts/sdk-release.mjs stage /path/to/artifact` at the approved revision. The stage check runs the two-hop transport and refusal suite through the SDK’s public payment transport export. It also runs eight signed payments through two separate TLS connections against the installed SDK. It needs the locked tsx test harness, a compatible OpenSSL CLI (3.5 or later with standalone MLKEM1024 and ML-DSA-87 TLS), curl, two loopback ports, and temporary Unix sockets.

## Install the accepted staging runtime

Run the installer at the approved revision. Independently supply `SDK_RELEASE_POLICY` and set `SDK_STAGED_SHA384` from the successful staging receipt in your release system. Choose a new path below a trusted POSIX directory on the target. The installer checks the signature, approval, archive, and staged digest, installs the exact bytes in isolation, verifies the locked dependencies, and atomically presents the finished installation. An existing deployment is preserved. The installed CLI resolves the SDK in its own node_modules. The deployment includes the strict staging entry points and excludes the local software custody fixtures.

```sh
node scripts/sdk-release.mjs install /var/staging/artifact /var/staging/payment-rc1
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging receiver /var/staging/operator/receiver.json
```

The release-bound CLI is derived from the Git objects named by the signed manifest. The runtime requires Node 24.18.0, OpenSSL with the strict provider, curl, custody access, the configured bank records and authenticated transport credentials.

## Verify the downstream installation

Run the check from the approved SDK checkout against an immutable application build or a read-only deployment snapshot. Supply the signed artifact, independently provisioned `SDK_RELEASE_POLICY` and approved staging digest `SDK_STAGED_SHA384`. The application directory should contain the installed npm package tree used by the service.

```sh
node scripts/sdk-release.mjs verify-installed /approved/sdk/artifact /app
```

The check scans the application's installed npm tree on disk, including nested dependencies, npm aliases and workspaces linked inside the supplied directory. It includes physically present copies under production npm settings and verifies each copy's version and packaged files against the signed archive. It returns a JSON receipt with the Git revision, package SHA-384, npm SHA-512 integrity, relative installation paths and file counts. Save the receipt with the application lockfile, immutable image digest, enabled SDK profile and synthetic acceptance results. A changed, missing or additional file in an SDK copy blocks the receipt. A linked SDK package or a dependency resolved outside the supplied application directory also blocks the receipt. The check is offline and reads the application tree without executing its dependencies.

Use the dependency-manager or bundler's build evidence for SDKs embedded in bundles or installed without an npm-compatible tree. Run verification separately in each application image or workspace used for settlement. An application that intentionally removed the SDK should provide removal evidence with its own build and test results.

## Run the hosted path

Pull-request acceptance rehearses the final npm publication in an empty offline cache, allowing a previously published revision to be retested. Protected release dry runs use the public registry and require an available package version.

Dispatch **Publish Library** on the approved default branch with **Dry run** enabled. Use pull-request staging acceptance to rehearse an unmerged revision with an ephemeral test signer. Its build, sign, stage, candidate publication, registry verification and promotion jobs transfer one immutable candidate between runners. Staging pins direct dependencies to the reviewed source lock and checks every installed registry dependency's version and integrity. It installs a private copy of the verified bytes with lifecycle scripts disabled. A failed payment or vector check withholds the staging digest. Candidate publication downloads the signed artifact again, checks its own policy and staged digest, and invokes npm with the verified tarball under the candidate tag. Publication requires an explicitly authorized manual dispatch with dry run disabled.
