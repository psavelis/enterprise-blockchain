# SDK staging and promotion

The Publish Library workflow builds one tarball from the approved checkout and supplies the commit and SHA-384 digest independently of the artifact transfer. It prepares a v2 manifest with the package, version, Git commit, filename, length and SHA-384 digest. The release operator signs that exact manifest using their enrolled ML-DSA-87 key. The workflow retrieves the same archive and manifest from the request run before attaching the detached signature. Staging and promotion verify the signature and archive using separately provisioned release policies. Promotion also requires the digest from successful staging.

## Rehearse SDK signing with an ephemeral key

The [SDK signing rehearsal](../../.github/workflows/sdk-signing-rehearsal.yml) generates an ML-DSA-87 key in memory, builds the SDK from locked inputs, attaches a detached signature and verifies the exact archive using its public test policy. GitHub records the run in `sdk-release-signing-rehearsal` and retains the manifest, detached signature, public policy and digest receipt. This rehearsal uses test trust. Production signing uses the enrolled operator and protected environments below.

```bash
npm run example:cnsa-payment-release -- --signing-only /absolute/path/to/new-evidence-directory
```

## Provision the release environments

1. The repository maintainer protects the upstream default branch and creates the `sdk-release-signing`, `sdk-staging` and `sdk-promotion` GitHub environments. In each environment, enroll independent required reviewers, enable Prevent self-review, disable administrator bypass and restrict deployment to protected branches or a single Branch rule naming the default branch. Anyone able to change the workflow, its protected ref or the deployment policy controls the release boundary.
2. The release owner independently enrolls the operator’s ML-DSA-87 public key and provisions `SDK_RELEASE_SIGNER_SPKI` in the signing environment as the Base64 SubjectPublicKeyInfo DER. Its SHA-384 fingerprint identifies the signer. The private key stays with the operator. Record the actual production signer, firmware, approved operating mode, and custody evidence. Remove the retired GitHub signing-key secret after migration. The promotion environment supplies `NPM_TOKEN` for separately authorized publication.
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

The workflow checks those settings through GitHub's read-only API before building and during signing, staging, registry verification and promotion. It compares the checked-out commit and the dispatched SHA with the current protected default-branch commit. Both registry write commands repeat that approval check before invoking npm. Save its configuration receipt with the GitHub job approvals for the release. You can also check the environment settings locally.

```sh
GITHUB_REPOSITORY=psavelis/enterprise-blockchain GITHUB_REF=refs/heads/main \
  GITHUB_SHA="$(git rev-parse HEAD)" node scripts/sdk-release-approvals.mjs
```

Protected staging uses the same digest-pinned Linux image as pull-request staging acceptance. Both workflows record the checked-out commit, Node build, OpenSSL verifier and provider list, curl, npm and kernel from that image. The protected job retains this record and the verified SDK installation receipt in `sdk-protected-staging-evidence`.

The release and rehearsal workflows pin their GitHub Actions to full commit SHAs. When updating a pin, verify the commit and release tag in the upstream action repository, review the change and update the shared pins together. Retain the runner’s resolved action SHAs alongside the release commit and staging evidence. [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)

## Prepare and sign the exact candidate

1. Dispatch **Publish Library** on the approved upstream default branch. Leave **Dry run** enabled and both signing inputs empty. Download `sdk-signing-request` from the successful run, and record the run ID, commit, archive SHA-384 and enrolled fingerprint.
2. Verify the manifest against the approved release record and archive. Have the operator sign the exact `manifest.json` bytes with pure ML-DSA-87 and an empty context. Keep the original file bytes, including the trailing newline. Encode the detached signature as one Base64 line. For example, `openssl base64 -A -in manifest.sig` encodes the signature returned by the signer.
3. Dispatch **Publish Library** again from the same approved revision. Supply `request_run_id` and `release_signature`, leaving **Dry run** enabled to exercise staging and simulated publication. The workflow checks the request run’s provenance, downloads its original artifact and verifies the detached signature before staging. If the default branch has advanced, prepare and approve a candidate for the new revision.
4. After release approval, dispatch with the same inputs and `dry_run=false`. Keep the original request artifact, release approval and verification receipts with the release record.

## Verify the registry copy before advancing the default tag

The publish job uploads the exact verified archive under the `release-candidate` dist-tag. An explicit version or candidate-tag install can see those public bytes. The default `latest` tag is advanced only after the read-only registry job succeeds. That job uses the staging trust policy without the npm publishing credential. It fetches the exact version from the public registry, verifies its SHA-512 integrity and compares its bytes to the independently verified ML-DSA-87 manifest and the staging SHA-384 receipt. The registry’s npm installation metadata must resolve `release-candidate` to that same version, tarball URL and SHA-512 integrity. Retain the `sdk-registry-verification` artifact with the signed pack and deployment record. If the version is temporarily unavailable, rerun the registry verification job after the registry reports it. A persistent absence or any mismatch holds downstream rollout for investigation.

Set the `SDK_EXPECTED_LATEST` variable in the protected promotion environment to the current default version from the approved rollout record. The final job uses the independently provisioned promotion policy to recheck the public bytes, checks the approved predecessor, moves `latest`, and reads the tag back. Keep the registry and promotion receipts with the release record. Release workflows serialize their publication operations. Coordinate any other npm tag writers through the same release authority.

If candidate publication completed before the job reported success, recover the signed artifact and staging digest from that run. Verify the already published version and resume from the approved promotion step with the same revision and separate environment policy. If npm takes time to serve the new tag, rerun promotion after propagation. Promotion rechecks the candidate tag before moving `latest`. Afterward, it verifies the version, tarball URL and integrity served to default installs. A retry checks the same metadata and keeps an already verified `latest` in place.

An operator can rerun the check from the approved revision with the independently provisioned `SDK_RELEASE_POLICY` and `SDK_STAGED_SHA384` recorded by staging.

```sh
node scripts/sdk-release.mjs verify-candidate /path/to/signed-artifact
```

Use `verify-registry` to check the exact published version when a later release has moved the candidate tag.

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

The check scans the application's installed npm tree on disk, including nested dependencies, npm aliases and workspaces linked inside the supplied directory. It includes physically present copies under production npm settings and verifies each copy's version and packaged files against the signed archive. It also resolves every required runtime dependency from each SDK copy, including Noble, Shamir secret sharing and their required transitive packages. It checks package identities, versions and file digests against the inventory inside the signed tarball. The SDK declares exact versions for its required runtime dependencies. Run the locked dependency install before packaging so npm can read the approved registry archives from its cache.

The JSON receipt records the Git revision, package SHA-384, npm SHA-512 integrity, relative installation paths and file counts. The receipt’s `providers` list includes the resolved paths and versions, approved archive integrities and installed file digests of the required runtime packages for each SDK copy. Save the receipt with the application lockfile, immutable image digest, enabled SDK profile and synthetic acceptance results. A changed, missing or additional file in an SDK copy blocks the receipt. A linked SDK package or a dependency resolved outside the supplied application directory also blocks the receipt. The check is offline and reads the application tree without executing its dependencies.

Pass one `--optional-peer` flag for each SDK integration or telemetry peer enabled in the application. The check uses the `package-lock.json` from the approved SDK revision and the registry archives already in the npm cache from the checkout's locked install. It verifies the selected peers and their resolved dependency trees for every installed SDK copy. The receipt's `optionalProviders` field records the selected peer names, verified package paths and digests, and optional transitive dependencies absent from the installation.

```sh
node scripts/sdk-release.mjs verify-installed /approved/sdk/artifact /app \
  --optional-peer @hyperledger/fabric-gateway --optional-peer @grpc/grpc-js
```

Supply separate approval and runtime evidence for features that use installed peers, particularly native modules and provider devices. The package check requires files to match the registry archive and will refuse binaries or other files added by an installation script.

Run verification separately in each application image or workspace used for settlement. An application that intentionally removed the SDK should provide removal evidence with its own build and test results.

## Verify a bundled application

Keep the installed SDK receipt from the same immutable application source and dependency tree used to build the bundle. Verify the signed SDK with independently provisioned trust, then verify the installed copies before bundling. Record the application commit, lockfile digest, build options, and exact bundler and Node versions. Perform installation and bundling in a trusted build environment with the reviewed dependency tree fixed between verification and build.

Collect the bundler's machine-readable input and output metadata. Confirm that contributing SDK files and their runtime providers resolve to the approved installation paths. Account for external modules in the runtime image and check any dynamically loaded dependencies with that image's installed SDK and provider evidence. A package installed in the build tree may contribute no files to an individual bundle. esbuild records contributing bytes and declared external imports in its [metafile](https://esbuild.github.io/api/#metafile).

Record SHA-384 for the bundle, all runtime chunks and assets, and the build metadata. Bind these digests and the SDK receipt to the application release through its approved signing or build attestation process. Verify the release record against the immutable deployment image or artifacts before enabling settlement. Use a second clean build with the same inputs to check reproduction where the build is deterministic. Exercise the enabled SDK profile from the deployed artifact in an authorized environment.

### Rehearse with the Node fixture

This fixture bundles the installed SDK's transport and MPC entry points. It uses synthetic loopback certificate tests and cross-provider vectors. Use Node 24.18.0 and the esbuild version from the approved SDK checkout's lockfile. Run the checkout's locked dependency installation first. Set `APP_ROOT` to a new absolute path and `SDK_CHECKOUT` and `SDK_ARTIFACT` to absolute paths. Supply `SDK_RELEASE_POLICY` and `SDK_STAGED_SHA384` through the independent verification channel.

```sh
node "$SDK_CHECKOUT/scripts/sdk-release.mjs" install "$SDK_ARTIFACT" "$APP_ROOT"
git -C "$SDK_CHECKOUT" archive HEAD -- \
  examples/quantum-safe-payment/bundled-consumer-check.mjs \
  examples/quantum-safe-payment/staging-transport-check.mjs \
  examples/hybrid-kem-settlement/test-payment-hops.mjs \
  examples/hybrid-kem-settlement/test-certificate-authority.mjs \
  examples/kyber-kem-key-exchange/consumer-check.mjs | tar -xf - -C "$APP_ROOT"

cd "$APP_ROOT"
mkdir evidence
node "$SDK_CHECKOUT/scripts/sdk-release.mjs" verify-installed "$SDK_ARTIFACT" "$PWD" \
  > evidence/sdk-install.json
"$SDK_CHECKOUT/node_modules/.bin/esbuild" \
  examples/quantum-safe-payment/bundled-consumer-check.mjs \
  --bundle --platform=node --format=esm --target=node24 \
  '--define:process.env.PAYMENT_PACKED_SDK="1"' \
  --outfile=bundle.mjs --metafile=evidence/build-meta.json
openssl dgst -sha384 bundle.mjs package-lock.json evidence/build-meta.json \
  > evidence/build-digests.txt

runtime=$(mktemp -d)
cp bundle.mjs package-lock.json "$runtime/"
(
  cd "$runtime"
  unset NODE_PATH NODE_OPTIONS
  node bundle.mjs > "$APP_ROOT/evidence/runtime.log"
)
```

The fixture uses its adjacent lockfile to report package versions. Retain the verified SDK receipt, metafile, test log and bundle digests with the application evidence. The strict TLS profile is selected at runtime by the enrolled transport settings and exercised against disposable identities.

## Run the hosted path

Pull-request acceptance rehearses the final npm publication in an empty offline cache, allowing a previously published revision to be retested. Protected release dry runs use the public registry and require an available package version.

Use pull-request staging acceptance to rehearse an unmerged revision with an ephemeral test signer. For the protected release rehearsal, use the signed request and **Dry run** as described above. Build, signature verification, staging, candidate publication, registry verification and promotion use the same candidate bytes. Staging pins direct dependencies to the reviewed source lock and checks every installed registry dependency's version and integrity. It installs a private copy of the verified bytes with lifecycle scripts disabled. A failed payment or vector check withholds the staging digest. Candidate publication downloads the signed artifact again, checks its own policy and staged digest, and invokes npm with the verified tarball under the candidate tag. Publication requires an explicitly authorized manual dispatch with dry run disabled.
