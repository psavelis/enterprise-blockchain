/** P2MR v2. Every fixed-width field uses its raw, unsigned big-endian bytes. */
export interface SpendTerms {
  domain: string;
  outputId: string;
  merkleRoot: string;
  leafHash: string;
  recipient: string;
  value: bigint;
}

function fixedHex(hex: string, size: number): Buffer {
  const digits = hex.replace(/^0x/, "");
  if (digits.length !== size * 2 || !/^[0-9a-f]+$/i.test(digits)) {
    throw new Error(`Expected ${size} bytes of hexadecimal data`);
  }
  return Buffer.from(digits, "hex");
}

export function encodeSpendMessage(terms: SpendTerms): Uint8Array {
  if (terms.value < 0n || terms.value >= 1n << 256n) {
    throw new RangeError("Expected an unsigned 256-bit output value");
  }
  return Buffer.concat([
    Buffer.from("P2MR_SPEND_V2\0", "ascii"),
    fixedHex(terms.domain, 32),
    fixedHex(terms.outputId, 32),
    fixedHex(terms.merkleRoot, 32),
    fixedHex(terms.leafHash, 32),
    fixedHex(terms.recipient, 20),
    fixedHex(terms.value.toString(16).padStart(64, "0"), 32),
  ]);
}
