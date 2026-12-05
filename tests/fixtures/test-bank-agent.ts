/** Acceptance fixture. All long-lived private keys stay in this test process. */
import { createServer } from "node:http";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  MlDsaSigner,
  KyberKem,
  type BankKey,
  type BankKeyPurpose,
} from "./staging-fixture-sdk.js";
if (process.env.NODE_ENV !== "test" || !process.send)
  throw new Error("Run as a test child process");
const directory = process.argv[2]!;
const dsa = new MlDsaSigner(),
  kem = new KyberKem();
const keys: BankKey[] = [];
const subjects: Record<string, BankKeyPurpose> = {
  sender: "instruction-signing",
  receiver: "envelope-decryption",
  risk: "officer-approval",
  payments: "officer-approval",
  audit: "officer-approval",
  replacement: "officer-approval",
};
for (const [subject, purpose] of Object.entries(subjects)) {
  const isKem = purpose === "envelope-decryption";
  const local = new Map<string, Uint8Array>();
  for (let rev = 0; rev < 2; rev++) {
    const pair = isKem
      ? kem.generateKeyPair("ml-kem-1024")
      : dsa.generateKeyPair("ml-dsa-87");
    const handle = randomUUID();
    keys.push({
      subject,
      purpose,
      handle,
      algorithm: isKem ? "ML-KEM-1024" : "ML-DSA-87",
      publicKey: Buffer.from(pair.publicKey).toString("base64"),
      x25519Spki: "",
    });
    local.set(handle, pair.secretKey);
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        if (req.method !== "POST" || req.url !== "/v1/operation")
          throw new Error();
        const request = JSON.parse(Buffer.concat(chunks).toString()) as {
          subject: string;
          purpose: string;
          handle: string;
          operation: string;
          algorithm: string;
          input: string;
        };
        const key = local.get(request.handle);
        if (
          request.subject !== subject ||
          request.purpose !== purpose ||
          !key ||
          request.operation !== (isKem ? "decapsulate" : "sign") ||
          request.algorithm !== (isKem ? "ML-KEM-1024" : "ML-DSA-87")
        )
          throw new Error();
        const input = Buffer.from(request.input, "base64");
        const output = isKem
          ? kem.decapsulate(input, key, "ml-kem-1024")
          : dsa.sign(input, key, "ml-dsa-87").signature;
        res.end(
          JSON.stringify({ result: Buffer.from(output).toString("base64") }),
        );
      } catch {
        res.writeHead(403);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(join(directory, subject + ".sock"), resolve);
  });
}
process.send(keys);
process.once("disconnect", () => process.exit(0));
