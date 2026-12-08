import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MlDsaSigner,
  encodeBankKeyRecord,
  fixtureCustodyConfig,
  fixtureCustodyTrust,
  type FixtureCustodyFault,
  ManagedBankProvider,
  StagingStore,
  readStagingRecoveryStateSha384,
  encodeStagingPolicy,
  stagingAccountBytes,
  type StagingAccount,
  type BankKey,
  type BankKeyRecord,
  type BankKeyPurpose,
  type StagingInstruction,
  type StagingPolicy,
} from "./staging-fixture-sdk.js";
export async function testCustody(dir: string, legacyRoster = false) {
  const bridge = fork(
    fileURLToPath(new URL("./test-bank-agent.ts", import.meta.url)),
    [dir],
    {
      env: { ...process.env, NODE_ENV: "test" },
      execArgv: ["--import", process.env.PAYMENT_TEST_TSX ?? "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  bridge.once("disconnect", () => bridge.kill());
  const keys = (
    await Promise.race([
      once(bridge, "message"),
      once(bridge, "exit").then(() => {
        throw new Error("Custody fixture exited");
      }),
    ])
  )[0] as BankKey[];
  const dsa = new MlDsaSigner(),
    root = dsa.generateKeyPair("ml-dsa-87"),
    file = join(dir, "payments.sqlite");
  writeFileSync(join(dir, "registrar.pub"), root.publicKey);
  const reopen = (database = file) =>
    new StagingStore(database, readFileSync(join(dir, "registrar.pub")));
  let store = reopen();
  const key = (subject: string, index = 0, purpose?: BankKeyPurpose) =>
    keys.filter(
      (k) => k.subject === subject && (!purpose || k.purpose === purpose),
    )[index]!;
  const enroll = (key: BankKey, revision = 1, revoked = false) => {
    const record: BankKeyRecord = {
      ...key,
      revision,
      revoked,
      validFrom: Date.now() - 1000,
      validUntil: Date.now() + 3600000,
    };
    const signature = Buffer.from(
      dsa.sign(encodeBankKeyRecord(record), root.secretKey, "ml-dsa-87")
        .signature,
    ).toString("base64");
    store.enroll(record, signature);
  };
  for (const entry of keys) {
    if (entry === key(entry.subject, 0, entry.purpose)) enroll(entry);
  }
  const officers = ["risk", "payments", "audit"];
  const officerCustody = (subject: string) => {
    const { deviceId, firmware, publicKey } = fixtureCustodyTrust(dir, subject);
    return { deviceId, firmware, publicKey: publicKey.toString("base64") };
  };
  const policySignature = (policy: StagingPolicy) =>
    Buffer.from(
      dsa.sign(encodeStagingPolicy(policy), root.secretKey, "ml-dsa-87")
        .signature,
    ).toString("base64");
  const rotate = (
    members: string[],
    revision: number,
    custody = officerCustody,
  ) => {
    const policy: StagingPolicy = {
      revision,
      officers: members.map((subject) => ({
        subject,
        handle: key(subject).handle,
        custody: custody(subject),
      })),
    };
    store.setPolicy(policy, policySignature(policy));
  };
  if (legacyRoster) {
    // Model an existing database written before custody requirements were added to rosters.
    const policy = {
      revision: 1,
      officers: officers.map((subject) => ({
        subject,
        handle: key(subject).handle,
      })),
    };
    const db = new DatabaseSync(file);
    try {
      db.prepare("INSERT INTO st_policy VALUES(?,?,?)").run(
        1,
        JSON.stringify(policy),
        policySignature(policy),
      );
    } finally {
      db.close();
    }
  } else {
    rotate(officers, 1);
  }
  async function configureAgent(message: object) {
    const ack = once(bridge, "message");
    bridge.send(message);
    const [status] = (await ack) as [unknown];
    if (status !== "configured")
      throw new Error("Custody fixture was not configured");
  }
  const open = (account: StagingAccount) =>
    store.openAccount(
      account,
      Buffer.from(
        dsa.sign(stagingAccountBytes(account), root.secretKey, "ml-dsa-87")
          .signature,
      ).toString("base64"),
    );
  open({ id: "sender", owner: "sender", cents: 100000 });
  open({ id: "eur-clearing", owner: "receiver", cents: 0 });
  open({ id: "other-clearing", owner: "receiver", cents: 0 });
  let generation = 0;
  const receiverAdmission = (database = file) => ({
    generation: ++generation,
    stateSha384: readStagingRecoveryStateSha384(database, root.publicKey),
  });
  let writerFence = store.activateReceiver(receiverAdmission());
  const provider = (subject: string) =>
    new ManagedBankProvider(
      subject,
      join(dir, subject + ".sock"),
      () => store.directory(),
      fixtureCustodyTrust(dir, subject),
    );
  const instruction: StagingInstruction = {
    sender: "sender",
    recipient: "receiver",
    beneficiary: "eur-clearing",
    cents: 250,
    nonce: "SEPA-023",
    expiresAt: Date.now() + 3600000,
  };
  return {
    get store() {
      return store;
    },
    dir,
    file,
    officers,
    key,
    provider,
    receiverAdmission,
    get writerFence() {
      return writerFence;
    },
    custodyConfig: (subject: string) => fixtureCustodyConfig(dir, subject),
    custodyTrust: (subject: string) => fixtureCustodyTrust(dir, subject),
    officerCustody,
    rotateAttestation: (subject: string) =>
      configureAgent({ subject, rotateAttestation: true }),
    fault: (
      subject: string,
      kind?: FixtureCustodyFault,
      purpose?: BankKeyPurpose,
    ) => configureAgent({ subject, kind, purpose }),
    instruction,
    enroll,
    rotate,
    signPolicy: policySignature,
    open,
    restart(database = file) {
      store.close();
      store = reopen(database);
      writerFence = store.activateReceiver(receiverAdmission(database));
    },
    close() {
      store.close();
      bridge.disconnect();
    },
  };
}
