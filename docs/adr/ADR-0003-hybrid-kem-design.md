# ADR-0003: Hybrid KEM for Post-Quantum Transition

## Status

Accepted

## Context

Cryptographically Relevant Quantum Computers (CRQCs) capable of running Shor's algorithm at scale don't exist yet, but data encrypted today could be harvested for future decryption ("harvest now, decrypt later").

For enterprise blockchain systems handling financial data with 10+ year confidentiality requirements, we need quantum-resistant key exchange. However, post-quantum algorithms are newer and have had less cryptanalysis than classical schemes.

## Decision

We implement an application-level **Hybrid KEM** combining X25519 with ML-KEM-768 for commercial payment envelopes. The commercial TLS path negotiates `X25519MLKEM768` separately. The strict payment profile uses standalone ML-KEM-1024. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html) · [Payment profiles](../architecture/post-quantum-transition.md)

### Construction

```typescript
// Both shared secrets fed into HKDF together
const combinedKey = hkdfSync(
  "sha256",
  Buffer.concat([x25519SharedSecret, kyberSharedSecret]),
  domainSalt,
  "hybrid-kem-v1",
  32,
);
```

### Security Properties

The application combiner is designed to retain confidentiality if one of its two inputs stays secret. Peer authentication and transcript binding depend on the payment envelope protocol. The commercial TLS group uses the key agreement specified for TLS. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024.html)

### Domain-Specific Salt

HKDF uses a domain-specific salt derived from SHA-256:

```typescript
const HKDF_SALT = createHash("sha256")
  .update("enterprise-blockchain:hybrid-kem-v1:salt")
  .digest();
```

This prevents key reuse across different application contexts.

## Consequences

### Positive

- Protection against both classical and quantum adversaries
- Follows proven transition patterns from major browsers
- NIST-standardized algorithms (FIPS 203)

### Negative

- ML-KEM-768 adds a 1,088-byte ciphertext and requires a 1,184-byte public key
- Slightly slower than pure classical KEM
- Must maintain both key types during transition period

## References

- `skills/post-quantum-crypto.md` - Full PQ crypto guidance
- `modules/mpc/src/hybrid-kem.ts` - Implementation
- NIST FIPS 203: https://csrc.nist.gov/pubs/fips/203/final
- [RFC 10024, hybrid key agreement in TLS 1.3](https://www.rfc-editor.org/rfc/rfc10024.html)
