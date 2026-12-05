import { readFileSync } from "node:fs";

import type {
  BankKeyRecord,
  StagingAccount,
  StagingPaymentRequest,
  StagingInstruction,
  StagingPolicy,
} from "../../modules/mpc/src/index.js";
const sdkName = "@psavelis/enterprise-blockchain/mpc";
const {
  ManagedBankProvider,
  createStagingEnvelope,
  receiveStagingEnvelope,
  signStagingApproval,
  StagingStore,
  verifyStagingReceipt,
} = (await import(sdkName)) as typeof import("../../modules/mpc/src/index.js");
import {
  startPaymentIngress,
  startPaymentReceiver,
  sendStagingPayment,
  type PaymentHop,
} from "./staging-transport.js";

interface StagingConfig {
  inbound: PaymentHop;
  outbound: PaymentHop;
  database: string;
  registrarPublicKeyFile: string;
  subject: string;
  custodySocket: string;
  custodyServiceUid?: number;
  expectedSender: string;
}
function read<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
export async function runStagingPayment(args: string[]) {
  const [role, configFile, inputFile] = args;
  const server = role === "ingress" || role === "receiver";
  if (!configFile || args.length !== (server ? 2 : 3))
    throw new Error(
      "Expected staging role, config file and input file (sender/approval/administration)",
    );
  const config = read<StagingConfig>(configFile);
  if (role === "ingress") {
    return startPaymentIngress(config.inbound, config.outbound);
  }
  const store = new StagingStore(
    config.database,
    readFileSync(config.registrarPublicKeyFile),
  );
  let listening = false;
  try {
    if (role === "enroll") {
      const doc = read<{ record: BankKeyRecord; signature: string }>(
        inputFile!,
      );
      store.enroll(doc.record, doc.signature);
      return;
    }
    if (role === "policy") {
      const doc = read<{ policy: StagingPolicy; signature: string }>(
        inputFile!,
      );
      store.setPolicy(doc.policy, doc.signature);
      return;
    }
    if (role === "account") {
      const doc = read<{ account: StagingAccount; signature: string }>(
        inputFile!,
      );
      store.openAccount(doc.account, doc.signature);
      return;
    }
    const provider = new ManagedBankProvider(
      config.subject,
      config.custodySocket,
      () => store.directory(),
      config.custodyServiceUid,
    );
    if (role === "approve") {
      console.log(
        JSON.stringify(
          signStagingApproval(
            store,
            provider,
            read<StagingInstruction>(inputFile!),
          ),
        ),
      );
      return;
    }
    if (role === "sender") {
      const request = read<StagingPaymentRequest>(inputFile!);
      const envelope = createStagingEnvelope(store, provider, request);
      console.info(
        JSON.stringify({
          event: "staging-envelope",
          bytes: Buffer.byteLength(JSON.stringify(envelope)),
        }),
      );
      const reply = await sendStagingPayment(config.outbound, envelope);
      console.log(
        JSON.stringify({
          receipt: verifyStagingReceipt(request.instruction, reply),
        }),
      );
      return;
    }
    if (role === "receiver") {
      if (!config.expectedSender)
        throw new Error("Receiver requires its enrolled sender identity");
      const receiver = await startPaymentReceiver(
        config.inbound,
        (envelope: unknown) =>
          Promise.resolve(
            receiveStagingEnvelope(
              store,
              provider,
              config.expectedSender,
              envelope,
            ),
          ),
      );
      receiver.once("close", () => store.close());
      listening = true;
      return receiver;
    }
    throw new Error("Unknown staging payment role");
  } finally {
    if (!listening) store.close();
  }
}
