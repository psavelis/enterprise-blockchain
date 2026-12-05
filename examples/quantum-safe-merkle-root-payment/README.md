# Merkle-root payment wire format v2

The local teaching profile signs each spend with ML-DSA-65 and uses SHA-256 for the ordered Merkle tree. A configured verifier reads the registry state and latest block, checks the spending script and signs a short-lived decision. The registry checks that decision, sender role and tree membership before paying. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)

## Reproduce the bytes and spend locally

Install Node 22.23 or later and Foundry with Solidity 0.8.24. From the repository root, run `git submodule update --init` and `npm ci`. Run `npm run example:p2mr-evm` to compile the registry, start a private loopback Anvil EVM, deploy an initialized proxy and post 42 synthetic wei. The example checks the committed vector against both TypeScript and Solidity, refuses a changed payee, checks the original output is still unspent, then pays the signed recipient once.

[The fixture](./vector-v2.json) contains the expected root, leaf, siblings, spend domain and complete message hex. Its synthetic ML-DSA seed consists of 32 copies of byte 7. It assumes the default Anvil test deployer, chain 31337 and a fresh chain for each run.

## Encoding rules

1. Serialize each script as compact UTF-8 JSON. Sort object keys lexicographically, preserve array order and omit undefined object fields. Public key commitments are SHA-256 over the lowercase ASCII hex representation of the serialized ML-DSA key.
2. Hash the serialized leaf with SHA-256. For each ordered pair, concatenate the two 64-character lowercase hex digests, then SHA-256 those **128 ASCII bytes**. Duplicate the final node whenever a level is odd and contains at least two nodes. A singleton tree keeps its leaf digest. Siblings start at the leaf. Bit `i` of the position mask is 1 for a left sibling and 0 for a right sibling.
3. The spend domain is SHA-256 over the 32-byte unsigned big-endian chain ID followed by the 20-byte registry proxy address. The signing bytes are ASCII `P2MR_SPEND_V2`, one zero byte, then the raw domain (32), output ID (32), root (32), selected leaf (32), recipient (20) and unsigned big-endian value (32). Sign those bytes with ML-DSA-65. There is no clock input. A unique output can settle once.

The v2 creation selectors explicitly register format 2. An upgraded registry identifies existing untagged outputs with `rootFormat(id) == 0`. They remain readable and spending fails closed. The old deployed code used Keccak over raw children, while old TypeScript roots used SHA-256 over hex text. Plan recovery or redemption on the existing deployment with its operators before upgrading a funded registry. The old entry points are retired. Local TypeScript tree roots retain their existing encoding.

## Who authorizes a spend

The Besu administrator grants `VERIFIER_ROLE` to the operator of a separate verification service. Its provider and registry address are trusted configuration. The reference implementation, `BesuSpendAuthority`, validates the selected path, spending signatures and policy against a snapshot of the latest block. Its Ethereum signer signs a SHA-256 digest of the decision prefix, full v2 owner message and 8-byte big-endian expiry using EIP-191. At inclusion the registry checks the verifier role, distinct relayer address, expiry, membership and unspent status. Compromising an authorized verifier can authorize a payment. The Ethereum decision signature and the relayer transaction are classical cryptography.

The Fabric and Corda mocks apply the same script rules inside each in-memory settlement method and take time from their host clock. Set each mock's spend domain to the EVM domain only for a test comparing the same synthetic output. Independent deployments require distinct domains. Real Fabric endorsement, Corda notarization and a production Besu deployment require separate verification.

The HSM policy requires a trusted ML-DSA-65 device attestation key provisioned by the operator. The reference verifier creates a single-use 32-byte random challenge bound to the slot, key hash, spend hash and a 60-second validity window. The attestation signature covers all these fields. String placeholders, missing trust configuration and expired challenges fail closed. The tests use a software device fixture. A deployment needs a real device protocol and verified device identity before it can claim hardware assurance.

Run `npm run example:p2mr-evm` to exercise three local adapters and the deployed settlement contract. All three adapters reject missing authorization, an unmet timelock and unverified attestation without spending. A valid proof posts once. The contract also refuses a relayer submission that lacks an authentic decision for its exact recipient.
