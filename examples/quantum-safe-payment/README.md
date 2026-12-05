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
