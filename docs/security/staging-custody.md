# Managed payment custody in staging

Each bank submits instructions through its own custody agent. The receiver credits EUR accounts in a persistent SQLite database. A consortium registrar authenticates public enrollment, the three-officer roster and opening balances. Private signing and decapsulation keys remain with the configured agent. The receiver process handles each temporary ML-KEM shared secret and decrypted instruction.

## Provisioning and failover

1. Provision a raw ML-DSA-87 registrar public key (2,592 bytes) through the bank's trusted configuration channel. Point `registrarPublicKeyFile` at this file. Put the receiver's `database` on persistent local or fenced block storage with filesystem locking, exclusive ownership and restricted permissions.
2. Give each sender and officer a separate copy of the signed **public enrollment and policy** journal. Apply registrar-signed updates to those replicas using the same `enroll` and `policy` commands. Give the receiver the authoritative stream of updates. The receiver checks the current keys and policy during its write transaction. Sender and officer processes need no access to its monetary database. Protect the receiver database and its backups as privileged payment data.
3. On failover, fence the old primary, transfer the current volume to its replacement and open the same database with the pinned registrar key. Use the [checked backup and restore procedure](#checked-backup-and-restore) for snapshots. Reconcile the latest enrollment, revocations, roster revision and committed postings with the operator's recovery log before accepting traffic. A stale snapshot can resurrect a retired key or spendable balance. Multi-host fencing, backup encryption and HSM recovery require an operator exercise.
4. Assign separate OS principals, handles and local agent endpoints to each officer, sender and receiver. Pin a custody service UID if the agent runs as another user. Restrict the parent socket directory to a trusted owner with no group/world write access. Have the agent authenticate its client and authorize its subject, operation and handle. The receiver needs decapsulation only. Receiver or sender access to all three officer credentials would invalidate organizational separation.

## Role commands

Use the verified release installation and the payment CLI described in the staging runbook. These source-checkout examples use Node with `tsx` and a built workspace SDK. Each command begins with `npm run example:quantum-safe-payment -- --profile=cnsa-2.0 --staging`, followed by a role and its files.

| Role and arguments                             | Input and result                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enroll config.json bank-record.json`          | Submit `{record, signature}`. Sign `encodeBankKeyRecord(record)` with the registrar's ML-DSA-87 key. The record contains subject, purpose, opaque handle, algorithm, base64 public key, empty x25519Spki, validity interval in epoch milliseconds, next revision and revocation flag. New handles must be unique. |
| `policy config.json policy.json`               | Submit `{policy, signature}`. The registrar signs `encodeStagingPolicy(policy)`. Start at revision 1, then increment by one. Supply exactly three distinct enrolled officers in the signed order, each with a subject and handle.                                                                                 |
| `account config.json opening.json`             | Submit `{account,signature}` on the receiver. The registrar signs `stagingAccountBytes({id,owner,cents})`. Reapplying an identical opening preserves current balances.                                                                                                                                            |
| `approve officer-config.json instruction.json` | The officer checks the proposed payment and calls their own agent to sign the order, roster revision and handle. The command outputs one JSON approval.                                                                                                                                                           |
| `receiver receiver-config.json`                | Listens for mutually authenticated backend connections, decrypts using its own custody agent and verifies the signed request.                                                                                                                                                                                     |
| `ingress ingress-config.json`                  | Forwards the envelope over an independently authenticated backend connection.                                                                                                                                                                                                                                     |
| `sender sender-config.json request.json`       | Takes `{instruction,approvals}`, signs and seals the instruction for its receiver, sends the envelope and prints the settlement receipt.                                                                                                                                                                          |

Every configuration for enrollment or custody needs `database` (absolute path) and `registrarPublicKeyFile`. Signing and decapsulation roles also need `subject`, `custodySocket` (absolute Unix socket) and optionally `custodyServiceUid`. The receiver pins `expectedSender` and configures its `inbound` transport. The sender configures `outbound`. The ingress takes only `inbound` and `outbound`.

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

The sender's source account has its subject as both account ID and owner. The beneficiary must belong to the named receiving bank. A new posting requires all three signatures on the exact order under the current roster. Duplicate authenticated delivery of an already posted instruction returns its original receipt. A different instruction with the same nonce fails. Preserve the nonce, payer, beneficiary, cents and expiry when retrying.

## Checked backup and restore

Freeze new postings and enrollment changes while establishing the recovery checkpoint. Record the database identity, last committed postings and balances, current roster, revocations and SHA-384 of the backup in the separately protected operator recovery log. Reconcile those records with the receiving ledger and the correspondent, if enabled, before approving the checkpoint. A backup checksum copied from the backup's storage location proves file integrity only.

Run `backup` with the current receiver's `database` and pinned `registrarPublicKeyFile`. SQLite creates a consistent snapshot including committed changes from its journal. The command writes a new snapshot and reports its SHA-384. The snapshot contains payment and credential enrollment records. Put the destination and its temporary staging directory on approved encrypted storage with restricted access and the applicable retention policy. Record wrapping-key rotation and recovery separately.

Before `restore`, fence the old writer, independently obtain the latest reconciled digest, and update the replacement's config with `recoveryBackupSha384` and a new absolute `database` path. Keep the registrar public key provisioned through the existing trust channel. The SDK checks the pinned digest, registrar anchor and SQLite consistency before publishing the replacement database. An existing database or SQLite sidecar causes refusal. Use a fresh path in a trusted directory and route traffic only after the new receiver is active.

```sh
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging backup receiver.json /approved/backup/payments.sqlite
node /var/staging/payment-rc1/payment.js --profile=cnsa-2.0 --staging restore replacement.json /approved/backup/payments.sqlite
```

If the latest backup predates any posting or enrollment change, keep writes fenced until the operator reconciles the journal and approves a new consistent checkpoint. After restoring, test a replay, an obsolete approval and a revoked handle under synthetic identifiers, and compare balances and receipts before reopening. Use `createStagingBackup` and `restoreStagingBackup` from the verified SDK's `/mpc` export for an equivalent operator-managed workflow.

## Managed agent protocol

The CLI contacts `POST /v1/operation` using HTTP over a local Unix socket with curl. Place the bridge on the same trusted host. The request includes `operation` (`sign` or `decapsulate`), `subject`, `purpose`, `handle`, `algorithm` and base64 `input`. For `ML-DSA-87`, sign the raw input and return the base64 detached signature in `{"result":"…"}`. For `ML-KEM-1024`, decapsulate the ciphertext and return the 32-byte ephemeral shared secret in the same wrapper. Use non-success HTTP status for unknown, inaccessible or retired handles. Each operation has an eight-second deadline. Keep private keys, shared secrets and raw request/response bodies out of logs.

The automated bridge lives under `tests/fixtures/`. The acceptance suite generates independent test keys inside that process and communicates through role-specific sockets. Hardware model, firmware, native algorithm support, key origin and non-exportability, principal isolation, restore behavior and validation identifiers require evidence from the operator and hardware vendor.

## Reproduction

```sh
npm run build:lib
NODE_ENV=test node --import tsx --test tests/staging-custody.test.ts tests/staging-recovery.test.ts
NODE_ENV=test PAYMENT_PACKED_SDK=1 node --import tsx --test tests/staging-payment.e2e.ts
```

The first test drives simultaneous detached approvals, two receiver processes, policy replacement, handle rotation and revocation, agent failures, signed account openings, beneficiary substitution and replay after restart. The recovery drill rejects a stale and a modified backup and preserves balances, revocations, the current roster and the original receipt after an independently pinned restore. The two-hop test drives eight distinct signed payments at concurrency four over an ingress and separate backend. Its JSON log records the envelope sizes, submission-through-posting time and amount credited. Fixture setup and officer approvals occur before the timed interval.
