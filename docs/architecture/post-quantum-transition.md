# Post-Quantum Cryptography Transition Guide

Start with a cryptographic inventory and the protection lifetime of each data set. Adversaries can collect encrypted traffic now and attempt to decrypt it later. Record public-key dependencies, firmware and software signing roots, and versions of hardware that will be difficult to replace. Prioritize high-value data and components with long procurement cycles. [NIST IR 8547, final](https://csrc.nist.gov/pubs/ir/8547/final) · [NSA December 2, 2026 advisory](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)

## NIST standards and the SDK profiles

[FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) defines ML-KEM for key establishment. [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) defines ML-DSA for signatures. [FIPS 205](https://csrc.nist.gov/pubs/fips/205/final) defines SLH-DSA. The SDK's staged payment profiles use these parameter sets and TLS modes.

| Payment profile     | TLS 1.3 key establishment                 | Payment signatures |
| ------------------- | ----------------------------------------- | ------------------ |
| Commercial          | X25519 with ML-KEM-768 (`X25519MLKEM768`) | ML-DSA-65          |
| Strict (`cnsa-2.0`) | Standalone ML-KEM-1024 (`MLKEM1024`)      | ML-DSA-87          |

Strict TLS uses `TLS_AES_256_GCM_SHA384`, ML-DSA-87 peer and issuer certificates, enrolled peer identities, and fresh revocation status on each hop. The staged strict payment envelope uses AES-256-GCM and HKDF-SHA-384. The SDK checks the configured runtime and certificate verifier identities. [Strict profile and TLS runbook](../security/cnsa-payment-staging.md)

The commercial TLS group is specified in [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html). The commercial application-level hybrid KEM, described in [ADR-0003](../adr/ADR-0003-hybrid-kem-design.md), derives an envelope key from its X25519 and ML-KEM-768 secrets using HKDF-SHA-256. The strict staging reference tracks the CNSA TLS and certificate/CRL Internet-Drafts at the revisions recorded in the runbook. The sponsor determines which profiles and validated products apply to an actual deployment. [NSA CNSA Suite](https://www.nsa.gov/Resources/CNSA-Suite/) · [CNSA TLS profile, revision 07](https://datatracker.ietf.org/doc/draft-becker-cnsa2-tls-profile/07/) · [CNSA certificate and CRL profile, revision 08](https://datatracker.ietf.org/doc/draft-jenkins-cnsa2-pkix-profile/08/)

## Size and interoperability checks

Record key and message sizes before rollout. The table gives the raw ML-KEM sizes. TLS records and encoded key formats add their own overhead. [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final)

| Parameter set | Encapsulation key | Decapsulation key | Ciphertext  | Shared secret |
| ------------- | ----------------- | ----------------- | ----------- | ------------- |
| ML-KEM-768    | 1,184 bytes       | 2,400 bytes       | 1,088 bytes | 32 bytes      |
| ML-KEM-1024   | 1,568 bytes       | 3,168 bytes       | 1,568 bytes | 32 bytes      |

Exercise encapsulation and decapsulation across approved providers. For an altered ciphertext of the expected length, ML-KEM implicit rejection produces different key material. Test that the enclosing authenticated protocol refuses the message and records no settlement. [Strict payment acceptance](../security/cnsa-payment-staging.md)

## Migration phases

1. Inventory each client, service, device, rail, and correspondent hop. Include firmware and release signing, custody, backup and recovery, and administration and telemetry. For each deployment instance record the algorithm, parameter set, purpose, exact provider or firmware, trust anchor, owner, required protection lifetime, and validation evidence.
2. Select the applicable policy and profile. Identify dependencies on earlier algorithms and record where each is still needed. If the deployment uses the commercial profile during migration, isolate it and monitor its use. Review acquisition and replacement dates with the accountable owners. Plan milestones using the applicable policy and required protection lifetime.
3. Verify the exact approved SDK archive, then exercise clean downstream installations and each enabled transport hop. Check authenticated peer identity, downgrade refusal, certificate status, rollover, custody and archival recovery. Keep rail simulators and excluded connectors outside strict settlement. Obtain direct evidence of each enabled rail's partner transport, native authority, finality and reconciliation before enabling settlement. [SDK production readiness](../security/sdk-production-readiness.md) · [Signed release and downstream verification](../security/sdk-release-staging.md)

## Run the reference examples

From a repository checkout, run the key-exchange examples and both synthetic payment profiles.

```sh
npm run example:kyber-kem
npm run example:hybrid-kem
npm run example:quantum-safe-payment -- --profile=commercial
npm run example:quantum-safe-payment -- --profile=cnsa-2.0
```

In external applications, import `KyberKem` and `HybridKem` from `@psavelis/enterprise-blockchain/mpc`. Use the README shipped with the resolved SDK version to check its exports and public contracts. For strict SDK acceptance, follow the signed staging workflow from a clean installation. [SDK API documentation](../../packages/enterprise-blockchain/README.md) · [Property tests](../../tests/kyber.property.test.ts)
