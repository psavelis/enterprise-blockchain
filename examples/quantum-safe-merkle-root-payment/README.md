# Merkle-root payment wire format v2

The local teaching profile signs each spend with ML-DSA-65 and uses SHA-256 for the ordered Merkle tree. A Besu relayer checks the spending script before sending the transaction. The registry checks membership against the output it is paying. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final)

## Reproduce the bytes and spend locally

Install Node 22.23 or later and Foundry with Solidity 0.8.24. From the repository root, run `git submodule update --init` and `npm ci`. Run `npm run example:p2mr-evm` to compile the registry, start a private loopback Anvil EVM, deploy an initialized proxy and post 42 synthetic wei. The example checks the committed vector against both TypeScript and Solidity, refuses a changed payee, checks the original output is still unspent, then pays the signed recipient once.

[The fixture](./vector-v2.json) contains the expected root, leaf, siblings, spend domain and complete message hex. Its synthetic ML-DSA seed consists of 32 copies of byte 7. It assumes the default Anvil test deployer, chain 31337 and a fresh chain for each run.

## Encoding rules

1. Serialize each script as compact UTF-8 JSON. Sort object keys lexicographically, preserve array order and omit undefined object fields. Public key commitments are SHA-256 over the lowercase ASCII hex representation of the serialized ML-DSA key.
2. Hash the serialized leaf with SHA-256. For each ordered pair, concatenate the two 64-character lowercase hex digests, then SHA-256 those **128 ASCII bytes**. Duplicate the final node whenever a level is odd and contains at least two nodes. A singleton tree keeps its leaf digest. Siblings start at the leaf. Bit `i` of the position mask is 1 for a left sibling and 0 for a right sibling.
3. The spend domain is SHA-256 over the 32-byte unsigned big-endian chain ID followed by the 20-byte registry proxy address. The signing bytes are ASCII `P2MR_SPEND_V2`, one zero byte, then the raw domain (32), output ID (32), root (32), selected leaf (32), recipient (20) and unsigned big-endian value (32). Sign those bytes with ML-DSA-65. There is no clock input. A unique output can settle once.

The v2 creation selectors explicitly register format 2. An upgraded registry identifies existing untagged outputs with `rootFormat(id) == 0`. They remain readable and spending fails closed. The old deployed code used Keccak over raw children, while old TypeScript roots used SHA-256 over hex text. Plan recovery or redemption on the existing deployment with its operators before upgrading a funded registry. The old entry points are retired. Local TypeScript tree roots retain their existing encoding.
