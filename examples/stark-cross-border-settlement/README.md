# Account-authorized STARK settlement

Run `npm run example:stark-settlement` with Node 22.14+ and the repository dependencies. The local example enrolls one ML-DSA-65 spending key for each synthetic mirror account. It signs outside the ledger using bank software-provider handles. The ledger looks up the registered key and verifies the exact transaction bytes before changing balances. The demo uses a mock prover and simulated settlement rails.

```text
Ledger refused the other signer, posted the owner transfer once and returned the same proof on retry
```

## Migrating callers

Supply `spendingPublicKey` during trusted account enrollment. Existing accounts without an enrolled owner cannot be debited. Authenticate ownership through the operator's onboarding process before migrating old records. Pin a deployment-specific ledger identifier in `new LedgerService(context, ledgerId, fundingPublicKey)`. Deposits require the separately configured funding authority. Control access to initial account funding and the persistence adapter.

Prepare the entire `TransactionPayload` using integer atomic-unit strings, a fresh transaction ID and idempotency key, creation and expiry timestamps in Unix milliseconds, and signed string metadata. Sign `context.transactionSigning.serializePayload(payload)` outside the service, then submit `{payload, signature}`. The versioned encoding uses a fixed-order UTF-8 JSON array and sorted metadata entries. The store atomically records both account deltas, the proof and the digest of those signed bytes. Retry the exact signed request if another writer advances the state root.

This commercial teaching profile uses ML-DSA-65 and process-local custody. The component signature standard and the NSA deployment benchmark have separate scopes. Device identity, recovery and production prover integration require independent evidence. [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) · [NSA advisory](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/)
