# Recover a document signing key

Run `npm ci` on Node 22.14 or later, then `npm run example:quantum-key-sharing`.

A software ceremony generates an ML-DSA-65 document key, splits its full secret encoding into five shares with a threshold of three, and signs the roster, share hashes, threshold and document public key with a separate ML-DSA-65 authority. Recovery checks the authority against an independently supplied trust key and ceremony ID. The recovered key signs a domain-separated SHA-256 document commitment. The verifier checks both signatures. Treat shares as bearer secrets and distribute them privately to distinct custodians. The example keeps test credentials in process.

```text
3 of 5 recovered the enrolled ML-DSA-65 key; original document verified
Custody refused two shares and mixed ceremonies; provenance refused the changed document
```

This educational software profile uses the existing ML-DSA-65 wrapper and `shamir-secret-sharing@0.0.4`. Upstream publishes its independent review reports for the byte-wise sharing primitive. Those reports cover their respective revisions. The application ceremony has separate trust and operational requirements. [Sharing library and reviews](https://github.com/privy-io/shamir-secret-sharing#security) · [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)

In a commercial process, use `createSigningCeremony` and `certifyDocument` from the SDK's `/mpc` export. Use `verifyDocument` to check existing documents for historical provenance. For strict payment keys, use [managed custody](../../docs/security/staging-custody.md). Historical integer shares and unsigned hash-ladder records remain educational artifacts. Enroll a fresh signing key to obtain a verifiable ceremony record.
