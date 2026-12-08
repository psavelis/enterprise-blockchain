import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ManagedBankProvider,
  fixtureCustodyTrust,
  receiveStagingEnvelope,
  signStagingApproval,
} from "./staging-fixture-sdk.js";
import {
  StagingStore,
  type StagingInstruction,
} from "./staging-fixture-sdk.js";
const [dir, subject, role, inputFile, writerFence] = process.argv.slice(2);
if (process.env.NODE_ENV !== "test" || !dir || !subject || !inputFile)
  throw new Error("Expected fixture arguments");
const store = new StagingStore(
  join(dir, "payments.sqlite"),
  readFileSync(join(dir, "registrar.pub")),
);
try {
  if (role === "receive") store.attachReceiver(writerFence ?? "");
  const provider = new ManagedBankProvider(
    subject,
    join(dir, subject + ".sock"),
    () => store.directory(),
    fixtureCustodyTrust(dir, subject),
  );
  const input: unknown = JSON.parse(readFileSync(inputFile, "utf8"));
  const result =
    role === "receive"
      ? receiveStagingEnvelope(store, provider, "sender", input)
      : signStagingApproval(store, provider, input as StagingInstruction);
  console.log(JSON.stringify(result));
} finally {
  store.close();
}
