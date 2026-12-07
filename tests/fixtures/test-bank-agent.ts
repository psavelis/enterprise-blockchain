/** Acceptance fixture. All long-lived private keys stay in this test process. */
import { createServer } from "node:http";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  MlDsaSigner,
  KyberKem,
  encodeManagedCustodyReceipt,
  fixtureCustodyConfig,
  type FixtureCustodyFault,
  type ManagedCustodyRequest,
  type BankKey,
  type BankKeyPurpose,
} from "./staging-fixture-sdk.js";
if (process.env.NODE_ENV !== "test" || !process.send)
  throw new Error("Run as a test child process");
const directory = process.argv[2]!;
const dsa = new MlDsaSigner(),
  kem = new KyberKem();
const keys: BankKey[] = [];
const subjects: Record<string, BankKeyPurpose[]> = {
  sender: ["instruction-signing"],
  receiver: ["envelope-decryption", "settlement-receipt"],
  risk: ["officer-approval"],
  payments: ["officer-approval"],
  audit: ["officer-approval"],
  replacement: ["officer-approval"],
};
type Fault = {
  subject: string;
  kind?: FixtureCustodyFault;
  purpose?: BankKeyPurpose;
  rotateAttestation?: true;
};
let selectedFault: Fault | undefined;
const attestationRotations = new Map<string, () => void>();
process.on("message", (message: Fault) => {
  if (message.rotateAttestation) attestationRotations.get(message.subject)!();
  else selectedFault = message;
  process.send?.("configured");
});
for (const [subject, purposes] of Object.entries(subjects)) {
  const local = new Map<
    string,
    { purpose: BankKeyPurpose; secretKey: Uint8Array; publicKeySha384: string }
  >();
  const { deviceId, firmware, publicKeyFile } = fixtureCustodyConfig(
    directory,
    subject,
  );
  const identity = { deviceId, firmware };
  let attestationKey = dsa.generateKeyPair("ml-dsa-87");
  writeFileSync(publicKeyFile, attestationKey.publicKey);
  let previous:
    | {
        result: string;
        attestation: { deviceId: string; firmware: string; signature: string };
      }
    | undefined;
  attestationRotations.set(subject, () => {
    attestationKey = dsa.generateKeyPair("ml-dsa-87");
    writeFileSync(publicKeyFile, attestationKey.publicKey);
    previous = undefined;
  });
  for (const purpose of purposes) {
    const isKem = purpose === "envelope-decryption";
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
      local.set(handle, {
        purpose,
        secretKey: pair.secretKey,
        publicKeySha384: createHash("sha384")
          .update(pair.publicKey)
          .digest("hex"),
      });
    }
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        if (req.method !== "POST" || req.url !== "/v2/operation")
          throw new Error();
        const request = JSON.parse(
          Buffer.concat(chunks).toString(),
        ) as ManagedCustodyRequest;
        const key = local.get(request.handle);
        const isKem = key?.purpose === "envelope-decryption";
        if (
          request.subject !== subject ||
          !key ||
          request.purpose !== key.purpose ||
          request.publicKeySha384 !== key.publicKeySha384 ||
          !/^[0-9a-f]{64}$/.test(request.attestationNonce) ||
          !Number.isSafeInteger(request.keyRevision) ||
          request.keyRevision < 1 ||
          request.operation !== (isKem ? "decapsulate" : "sign") ||
          request.algorithm !== (isKem ? "ML-KEM-1024" : "ML-DSA-87")
        )
          throw new Error();
        const input = Buffer.from(request.input, "base64");
        if (input.toString("base64") !== request.input) throw new Error();
        const kind =
          selectedFault?.subject === subject &&
          (!selectedFault.purpose || selectedFault.purpose === key.purpose)
            ? selectedFault.kind
            : undefined;
        if (kind === "timeout") return;
        if (kind === "rejected" || kind === "malformed") {
          res.writeHead(kind === "rejected" ? 503 : 200);
          res.end("Synthetic custody diagnostic");
          return;
        }
        if (kind === "replay") {
          if (!previous) throw new Error();
          res.end(JSON.stringify(previous));
          return;
        }
        const output = isKem
          ? kem.decapsulate(input, key.secretKey, "ml-kem-1024")
          : dsa.sign(input, key.secretKey, "ml-dsa-87").signature;
        if (kind === "empty-signature" && !isKem) output.fill(0);
        const signedRequest =
          kind === "revision"
            ? { ...request, keyRevision: request.keyRevision + 1 }
            : request;
        const signature = Buffer.from(
          dsa.sign(
            encodeManagedCustodyReceipt(identity, signedRequest, output),
            attestationKey.secretKey,
            "ml-dsa-87",
          ).signature,
        ).toString("base64");
        const result = Buffer.from(output);
        if (kind === "result") result[0] = result[0]! ^ 1;
        const attestation = { ...identity, signature };
        const reply = { result: result.toString("base64"), attestation };
        if (!kind) previous = reply;
        res.end(
          JSON.stringify(kind === "missing" ? { result: reply.result } : reply),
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
