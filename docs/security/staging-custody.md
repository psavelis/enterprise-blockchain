# Managed payment custody in staging

Each bank submits instructions through its own custody agent. The receiver credits EUR accounts in a persistent SQLite database. A consortium registrar authenticates public enrollment, the three-officer roster and opening balances. Private signing and decapsulation keys remain with the configured agent. The receiver process handles each temporary ML-KEM shared secret and decrypted instruction.

## Provisioning and failover

1. Provision a raw ML-DSA-87 registrar public key (2,592 bytes) through the bank's trusted configuration channel. Point `registrarPublicKeyFile` at this file. Put the receiver's `database` on persistent local or fenced block storage with filesystem locking, exclusive ownership and restricted permissions.
2. Give each sender and officer a separate copy of the signed **public enrollment and policy** journal. Apply registrar-signed updates to those replicas using the same `enroll` and `policy` commands. Give the receiver the authoritative stream of updates. The receiver checks the current keys and policy during its write transaction. Sender and officer processes need no access to its monetary database. Protect the receiver database and its backups as privileged payment data.
3. On failover, revoke the old primary’s access to the volume and custody credentials. Move the current volume to its replacement and activate a new receiver generation with the pinned registrar key. Use the [checked backup and restore procedure](#checked-backup-and-restore) for snapshots. Reconcile the latest enrollment, revocations, roster revision and committed postings with the operator's recovery log before accepting traffic. A stale snapshot can resurrect a retired key or spendable balance. Multi-host fencing, backup encryption and HSM recovery require an operator exercise.
4. Assign separate OS principals, handles and local agent endpoints to each officer, sender and receiver. Pin a custody service UID if the agent runs as another user. Restrict the parent socket directory to a trusted owner with no group/world write access. Have the agent authenticate its client and authorize its subject, operation and handle. Give the receiver an ML-KEM-1024 decapsulation handle and a separate ML-DSA-87 settlement-receipt handle. Enroll the receipt key with purpose "settlement-receipt" for the receiving bank and distribute the registrar-signed enrollment through the trusted key directory before activation. Receiver or sender access to all three officer credentials would invalidate organizational separation.

## Role commands

Use the verified release installation and the payment CLI described in the staging runbook. These source-checkout examples use Node with `tsx` and a built workspace SDK. Each command begins with `npm run example:quantum-safe-payment -- --profile=cnsa-2.0 --staging`, followed by a role and its files.

| Role and arguments                             | Input and result                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enroll config.json bank-record.json`          | Submit `{record, signature}`. Sign `encodeBankKeyRecord(record)` with the registrar's ML-DSA-87 key. The record contains subject, purpose, opaque handle, algorithm, base64 public key, empty x25519Spki, validity interval in epoch milliseconds, next revision and revocation flag. New handles must be unique. |
| `policy config.json policy.json`               | Submit `{policy, signature}`. The registrar signs `encodeStagingPolicy(policy)`. Start at revision 1, then increment by one. Supply exactly three distinct enrolled officers in the signed order, each with a subject and handle.                                                                                 |
| `account config.json opening.json`             | Submit `{account,signature}` on the receiver. The registrar signs `stagingAccountBytes({id,owner,cents})`. Reapplying an identical opening preserves current balances.                                                                                                                                            |
| `approve officer-config.json instruction.json` | The officer checks the proposed payment and calls their own agent to sign the order, roster revision and handle. The command outputs one JSON approval.                                                                                                                                                           |
| `recovery-checkpoint config.json`              | Read the SHA-384 commitment of a reconciled database's settlement state.                                                                                                                                                                                                                                          |
| `receiver receiver-config.json`                | Listens for mutually authenticated backend connections, decrypts using its own custody agent and verifies the signed request.                                                                                                                                                                                     |
| `ingress ingress-config.json`                  | Forwards the envelope over an independently authenticated backend connection.                                                                                                                                                                                                                                     |
| `sender sender-config.json request.json`       | Takes `{instruction,approvals}`, signs and seals the instruction for its receiver, sends the envelope and prints the settlement receipt.                                                                                                                                                                          |

Every configuration for enrollment or custody needs `database` (absolute path) and `registrarPublicKeyFile`. Signing and decapsulation roles also need `subject`, `custodySocket` (absolute Unix socket), `custodyAttestation`, and optionally `custodyServiceUid`. Set `custodyAttestation.deviceId` and `custodyAttestation.firmware` to the approved identity and firmware and `custodyAttestation.publicKeyFile` to the absolute path of its independently enrolled 2,592-byte raw ML-DSA-87 public key. Provision the attestation key separately from payment signing and decapsulation keys. The receiver pins `expectedSender`, configures its `inbound` transport and supplies `receiverAdmission` using the current approved state and a fresh generation from the independent operating record. The sender configures `outbound`. The ingress takes only `inbound` and `outbound`.

```json
{
  "sender": "origin-bank",
  "recipient": "receiving-bank",
  "beneficiary": "eur-clearing",
  "cents": 250,
  "nonce": "payment-unique-reference",
  "expiresAt": 1800000000000
}
```

The sender's source account has its subject as both account ID and owner. The beneficiary must belong to the named receiving bank. A new posting requires all three signatures on the exact order under the current roster. The receiver signs an acknowledgement of the SHA-384 order commitment under its dedicated receipt key while holding the fenced SQLite write transaction. The receiver sends the acknowledgement after commit. If signing fails on a new payment, both balances and the posting journal stay unchanged. A duplicate authenticated delivery returns the original receipt identifier with a signature from the currently enrolled receipt key. A different instruction with the same nonce fails. Preserve the nonce, payer, beneficiary, cents and expiry when retrying.

SDK senders call `verifyStagingReceipt(directory, instruction, reply)` with a current, independently provisioned CNSA directory. The CLI uses its replica of the registrar-signed enrollment journal and prints the verified receipt identifier. The acknowledgement establishes the receiver's local staging posting. Obtain production rail authorization and finality evidence from the designated partner.

## Enroll each officer's custody authority

In the three-officer policy, add a custody object to each officer with deviceId, firmware and publicKey. Supply publicKey as the canonical Base64 encoding of the raw ML-DSA-87 attestation key. Use separate signing and attestation keys for each officer. Verify the custody principals and approved partition or device identities independently before the registrar signs the roster with encodeStagingPolicy. The signing process checks its local custody trust against the current roster before requesting a detached approval. The receiver checks both the officer signature and the attestation receipt over the operation, enrolled key revision, exact signed order and fresh operation nonce before any new posting.

For attestation key, device or firmware replacement, appraise the new trust and sign a higher roster revision. Distribute the current roster and update the relevant approver configuration before collecting new approvals. A previously signed roster without custody anchors can be read and restored for reconciliation. Enroll a higher revision with the custody anchors to authorize new postings. Already committed retries still use the original receipt identifier when the route keys and receiver writer are current.

## Retain payment envelopes

By default the staging receiver retains the order, approvals and local receipt identifier in its posting journal. The wire envelope is transient. For a retention requirement, seal the authenticated delivery while the sending and receiving keys are still current. Use `archiveCnsaPayment(directory, recipient, expectedRoute, wireBytes, archiveKey, retainUntil)` from the SDK. Pass the exact received JSON bytes, up to 256 KiB, and the expected route from trusted configuration. The SDK verifies the route and sender signature through current managed custody, then seals both the original wire bytes and the authenticated instruction with AES-256-GCM.

Provision a 256-bit archive key with an immutable version ID and give archive readers their own authorization. Keep the archive key separate from live payment and database backup keys. Record the returned SHA-384 digest, key ID and exclusive retention deadline in the independently controlled archive register. Use the register to supply approval to `readCnsaPaymentArchive(archiveBytes, archiveKey, approval)` after storage or backup recovery. Copy the sealed bytes to approved backup media and keep the archive key and approval register under separate access controls. The read operation requires the approved version and verifies the digest, archive authentication and deadline. Historical archive access uses the archive key after the transport recipient key is retired. The archive records an authenticated delivery. Use the signed receipt and partner records for posting and finality evidence.

Set the deadline from the governing retention schedule. Rotate archive keys on the approved cryptoperiod and keep a count of every encryption under a key across writers. To retire a key before its last archive expires, use rekeyCnsaPaymentArchive to verify the approved bytes and seal them under a new key version with the original deadline. Record the new digest and key version independently, verify a read from backup, and retire access to the superseded copies and key under the storage policy. Apply the AES-GCM limit of 2³² invocations with random IVs. On expiry, remove the copies from the archive and approved backup inventory under the storage policy, and retire the key once the last authorized archive expires. Verify expired reads fail and check disposal through the approved operator process.

## Admit a receiver

Provision `receiverAdmission.generation` as a positive integer greater than every previous activation for the deployment. Set `receiverAdmission.stateSha384` from the independently approved current recovery checkpoint. The receiver checks the state and reserves the generation in one SQLite write transaction before opening its payment listener. After admission, the SDK rechecks the writer fence inside every settlement transaction. A superseded receiver cannot post or return a settlement receipt from the shared database. If startup fails after reserving a generation, approve a newer generation for the next attempt.

SDK consumers use `StagingStore.activateReceiver` before receiving. It returns a writer token for additional authorized workers sharing the same database to present to `attachReceiver`. Transfer that token through a protected channel and keep it out of logs. The CLI activates its own writer and keeps the token local. Support failover across separate copies or hosts by revoking the old writer’s storage and custody access before activating the replacement.

## Checked backup and restore

Fence the writer and reconcile the authoritative ledger against the receiving ledger and any enabled correspondent. Record the deployment, last committed postings, balances, enrollment and revocation history, current roster, approved archive SHA-384 and encryption key ID in the protected operator recovery log. Use `recovery-checkpoint` against the reconciled database to obtain `stateSha384` for the current checkpoint. Obtain the current state commitment from that protected record independently of the archive and its metadata.

Use `backup-encrypted` for portable archives. Provide the current receiver's `database`, pinned `registrarPublicKeyFile` and `recoveryEncryption` settings. `recoveryEncryption.keyId` identifies the immutable key version and uses 1–128 ASCII letters, digits, dots, underscores or hyphens. `recoveryEncryption.keyFile` points to a restricted absolute operator-managed secret mount containing exactly 32 raw bytes. Provision a dedicated AES-256 key for this purpose. The process reads the key into Node crypto memory, which requires explicit approval of the host and cryptographic provider. Keep key bytes out of backup storage, command lines and the recovery log.

The archive uses AES-256-GCM with a random 96-bit IV and a 128-bit tag. The versioned header and the operator-provided key ID are authenticated. Record the returned ciphertext SHA-384 and key ID with the reconciled ledger checkpoint through a separate trust channel. The archive holds up to 64 GiB minus 32 bytes of snapshot data. Count encryptions across every writer sharing a key and rotate on the approved cryptoperiod and before the GCM invocation limit of 2³². Retain prior key versions with decrypt-only operator access for the approved archive lifetime. Drill access to an approved historical archive after rotation and denial after retirement. [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)

SQLite takes a consistent snapshot including committed changes from its journal. The encrypted backup uses temporary plaintext on the database volume. The restore uses a temporary ciphertext copy and plaintext on the replacement database volume. Use approved encrypted volumes with restricted directories for both databases, allow space for the working copies and follow the storage policy for interrupted-job remnants. Set retention and disposal for the archive, working copies and dependent keys.

Before `restore-encrypted`, fence the old writer and set `recoveryBackupSha384`, `recoveryStateSha384`, the approved key configuration, the independently provisioned `registrarPublicKeyFile`, and a fresh absolute `database` path. Supply the approved archive digest and separately reconciled state commitment. The latter binds the registrar, enrollment and revocation history, signed officer rosters, account owners and balances, and posting receipts and approvals. The SDK compares both digests before publishing a replacement and clears the archive’s writer fence while preserving the last generation. Restore returns the verified input archive digest. An existing database or SQLite sidecar causes refusal.

```sh
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging recovery-checkpoint receiver.json
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging backup-encrypted receiver.json /approved/backup/payments.archive
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging restore-encrypted replacement.json /approved/backup/payments.archive
```

The `/mpc` SDK exports `createEncryptedStagingBackup` and `restoreEncryptedStagingBackup`. Each takes a `StagingBackupKey` with the approved key ID and a 32-byte Node crypto secret `KeyObject` from the consumer's key provisioning path. `readStagingRecoveryStateSha384` computes the state commitment on a reconciled reference database. Both restore APIs require the approved state SHA-384 as their final argument. The `backup` and `restore` roles and `createStagingBackup` and `restoreStagingBackup` APIs handle raw SQLite snapshots. Keep those snapshots and working copies inside approved encrypted storage.

If the latest backup predates a posting or enrollment change, keep writes fenced and reconcile the journal before approving a new checkpoint. Use a separate isolated, read-only review environment and an explicitly approved historical checkpoint for historical archive inspection. The operator controls freshness by obtaining the current commitment from the protected reconciliation record. After restoring, test a replay, an obsolete approval and a revoked handle under synthetic identifiers before reopening. [SQLite read isolation](https://www.sqlite.org/isolation.html)

## Managed agent protocol

The CLI contacts `POST /v2/operation` over a local Unix socket. Place the bridge on the same trusted host. The request contains `operation`, `subject`, `purpose`, `handle`, `algorithm`, `keyRevision`, `publicKeySha384`, `attestationNonce` and base64 `input`. The nonce is freshly generated for each request. Check the authenticated subject and requested operation against the live device handle, actual public-key digest, and current approved key enrollment before operating.

Return canonical base64 in `result`. This is the detached payment signature for ML-DSA-87 operations or the 32-byte shared secret for ML-KEM-1024 decapsulation. Also return `attestation` with `deviceId`, `firmware` and the canonical base64 ML-DSA-87 `signature` of the operation receipt. Use the attestation identity and state determined by the approved device or attestation service. The SDK’s `encodeManagedCustodyReceipt` defines the signed bytes, binding the nonce, device, firmware, subject, operation, purpose, handle, algorithm, enrollment revision, public-key digest, and SHA-384 of the input and result. The client refuses unsigned responses and responses tied to another request, result or enrolled device before using the result. Each operation has an eight-second deadline.

Return a non-success HTTP status for inaccessible or retired handles. Keep private keys, shared secrets, raw request and response bodies out of logs.

The `/mpc` SDK exports `ManagedCustodyError` for local custody diagnostics. The reference receiver emits a `staging-custody-refused` event with the code on its local standard error stream. Record the code with an application correlation ID and keep it on the operator side of the payment boundary. The strict transport logs its own fixed refusal reasons and uses a generic warning for application errors.

| Code                  | Operator check                                                                                              |
| --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `CUSTODY_SOCKET`      | Verify the local socket path, owner and parent directory permissions.                                       |
| `CUSTODY_TIMEOUT`     | Check bridge responsiveness, device health and request backlog. Reconcile settlement before retrying.       |
| `CUSTODY_TRANSPORT`   | Check the local curl binary and whether it can reach the running bridge.                                    |
| `CUSTODY_AGENT`       | Check the bridge’s redacted service status and current handle authorization.                                |
| `CUSTODY_RESPONSE`    | Check protocol version, response encoding, and the expected result size.                                    |
| `CUSTODY_ATTESTATION` | Verify the enrolled device and firmware, attestation key, and receipt binding before using the agent again. |

The automated bridge lives under `tests/fixtures/`. It generates separate software keys for each role and its test attestation identity. The receipt authenticates claims from the enrolled attestation authority. Production enrollment still requires independently appraised manufacturer and operator evidence for the hardware model, actual firmware, key origin and non-exportability, approved algorithm and service mode, principal isolation, restore behavior and validation identifiers. Review the verification result during device replacement or firmware updates and coordinate the rollover of the pinned attestation policy. [Remote attestation evidence and freshness](https://www.rfc-editor.org/rfc/rfc9334.html#section-10.2)

## Reproduction

```sh
npm run build:lib
NODE_ENV=test node --import tsx --test tests/staging-custody.test.ts tests/staging-recovery.test.ts
NODE_ENV=test PAYMENT_PACKED_SDK=1 node --import tsx --test tests/staging-payment.e2e.ts
```

The first test drives simultaneous detached approvals, two receiver processes, policy replacement, handle rotation and revocation, agent failures, signed account openings, beneficiary substitution and replay after restart. The recovery drill rejects a stale and a modified backup and preserves balances, revocations, the current roster and the original receipt after an independently pinned restore. The encrypted recovery drill also refuses a changed tag, mismatched key or key ID, and a plaintext archive. It exercises rotation and historical restore while preserving the receipt and balances. The two-hop test drives eight distinct signed payments at concurrency four over an ingress and separate backend. Its JSON log records the envelope sizes, submission-through-posting time and amount credited. Fixture setup and officer approvals occur before the timed interval.
