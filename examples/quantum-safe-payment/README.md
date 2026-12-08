# Quantum-safe payment

Run `npm run example:quantum-safe-payment` with Node 22.14 or later and the repository dependencies installed.

The synthetic sending bank signs an instruction with ML-DSA-65. The receiving bank decrypts a store-and-forward X25519 + ML-KEM-768 envelope and checks the signature against its trusted directory. AES-256-GCM protects the instruction and signature. The directory pins a consortium registrar public key at startup. A signed, monotonically versioned record binds a bank, handle, purpose, algorithm, public key, validity interval and revocation status. The registrar is responsible for authenticating enrollment. A verifier needs current directory state and a trusted clock.

The example rotates the signer and checks the previous handle and a decryption-only handle are refused. The software provider keeps secret keys in process memory. The example creates fresh institutions and a registrar on each run. An operational directory would need durable revision and revocation state. Device identity, non-exportability and vendor recovery require independent tests on the target device.

```text
Software bank directory: revoked and wrong-purpose handles refused
Receiver decrypted the envelope and verified the instruction under the rotated ML-DSA-65 key
```

The parameter choices are an educational commercial-payments profile. NIST specifies the component lattice algorithms. The December 2026 NSA deployment benchmark covers U.S. National Security Systems and uses different parameter sets. [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) · [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) · [NSA advisory](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)

## Settlement committee

The signed bank instruction contains the beneficiary account, nonce and expiry. The officers sign a fixed-order UTF-8 JSON array with the domain `payment-approval/v1`, SHA-256 of the authenticated instruction bytes, source, beneficiary, currency, integer cents, nonce and expiry. The ledger loads three enrolled public credentials from trusted policy and verifies all three signatures. SQLite commits the debit, credit, signatures and receipt in one transaction. A retry with the same authorized payment returns the stored decision after restart.

The local harness runs three signer processes on one machine using distinct mode-0600 test credentials. To hold credentials independently, each officer runs `node --import tsx examples/quantum-safe-payment/officer.ts issue ROLE ./officer.key` on their own workstation. The ceremony operator authenticates each public credential before enrolling it. Each officer inspects the order JSON and runs `node --import tsx examples/quantum-safe-payment/officer.ts approve ROLE ./officer.key < approved-order.json`, returning the detached signature. The settlement service accepts public credentials and approvals. Protect database administration and enrollment independently in a deployment.

```text
Committee ledger refused two approvals and a mismatched beneficiary; balances unchanged
Three enrolled officers approved. One posting, identical retry receipt: <SHA-256>
```

## Opt in to the CNSA 2.0 parameter reference

Run with Node.js 24.18 or later for the complete local exercise.

    npm run example:quantum-safe-payment -- --profile=cnsa-2.0
    npm run example:cnsa-payment-tls
    npm run example:cnsa-payment-release

The first command selects standalone ML-KEM-1024, pure ML-DSA-87, AES-256-GCM, HKDF-SHA-384 and SHA-384 order and receipt digests. The existing command defaults to the commercial profile. A versioned envelope binds the selected suite, both bank identities, the payment reference, both enrolled key handles and the KEM ciphertext to AEAD and the instruction signature. The receiver selects the policy independently, then opens and verifies the instruction before requesting three ML-DSA-87 approvals. The SQLite ledger enforces the enrolled roster, profile, expiry and nonce. The SDK exposes these controls through the `@psavelis/enterprise-blockchain/mpc` export.

The TLS command requires an OpenSSL CLI with standalone MLKEM1024 and mldsa87 in TLS 1.3. Set `PAYMENT_OPENSSL` to the OpenSSL path for the loopback fixtures. For the SDK transport, configure each hop's `certificateVerifier.executable` and `certificateVerifier.sha384` from the independently approved deployment record. It negotiates TLS_AES_256_GCM_SHA384 between loopback endpoints with ML-DSA-87 mutual authentication. The test checks certificate issuance, leaf rollover, revocation, expiry and recovery under a replacement root. The commercial transport command continues to use X25519MLKEM768 and P-256 credentials. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) · [CNSA TLS draft revision 07](https://datatracker.ietf.org/doc/draft-becker-cnsa2-tls-profile/07/) · [CNSA PKIX draft revision 08](https://datatracker.ietf.org/doc/draft-jenkins-cnsa2-pkix-profile/08/)

The release command requires a committed integration revision. The local signer signs a SHA-384 manifest of the packed SDK and an independently configured verifier checks the detached ML-DSA-87 signature and artifact bytes before installation. It then runs the existing primitive interop checks and both payment profiles from an isolated npm consumer. Supply a new directory after `--` to retain the tarball, signed manifest and public trust material.

The exercise uses synthetic data, software test keys and loopback traffic. The payment envelope uses the recipient's enrolled key for store-and-forward. For required retention, seal the authenticated envelope with a separate archive key and an independently approved deadline. Review stored copies separately from ephemeral TLS protection. [Envelope archive procedure](../../docs/security/staging-custody.md#retain-payment-envelopes) Actual partner, gateway and ledger links require their own evidence.

## Operator staging

The staging sender, ingress and receiver run as separate roles. The receiver posts an authenticated instruction only after it verifies the bank signature, the current approval policy, three officer signatures and both account owners. Install the verified SDK and provision independent transport and custody credentials before starting the roles. [Staging runbook and evidence matrix](../../docs/security/cnsa-payment-staging.md)
