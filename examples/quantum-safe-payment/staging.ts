import { createSecretKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import type {
  BankKeyRecord,
  StagingAccount,
  StagingPaymentRequest,
  StagingInstruction,
  StagingPolicy,
  StagingReceiverAdmission,
} from "../../modules/mpc/src/index.js";
const sdkName = "@psavelis/enterprise-blockchain/mpc";
const {
  ManagedBankProvider,
  ManagedCustodyError,
  createStagingEnvelope,
  receiveStagingEnvelope,
  signStagingApproval,
  StagingStore,
  createStagingBackup,
  createEncryptedStagingBackup,
  restoreStagingBackup,
  restoreEncryptedStagingBackup,
  readStagingRecoveryStateSha384,
  verifyStagingReceipt,
} = (await import(sdkName)) as typeof import("../../modules/mpc/src/index.js");
import type { StrictPaymentHop } from "../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js";
const transportSdkName = "@psavelis/enterprise-blockchain/payment-transport";
const {
  startStrictPaymentIngress,
  startStrictPaymentReceiver,
  sendStrictPayment,
} = (await import(
  transportSdkName
)) as typeof import("../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js");

interface StagingConfig {
  inbound: StrictPaymentHop;
  outbound: StrictPaymentHop;
  database: string;
  registrarPublicKeyFile: string;
  recoveryBackupSha384?: string;
  recoveryStateSha384?: string;
  recoveryEncryption?: { keyId: string; keyFile: string };
  subject: string;
  custodySocket: string;
  custodyServiceUid?: number;
  custodyAttestation?: {
    deviceId: string;
    firmware: string;
    publicKeyFile: string;
  };
  expectedSender: string;
  receiverAdmission?: StagingReceiverAdmission;
}
function read<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
export async function runStagingPayment(args: string[]) {
  const [role, configFile, inputFile] = args;
  const withoutInput =
    role === "ingress" || role === "receiver" || role === "recovery-checkpoint";
  if (!configFile || args.length !== (withoutInput ? 2 : 3))
    throw new Error(
      "Expected staging role, config file and input file (sender/approval/administration)",
    );
  const config = read<StagingConfig>(configFile);
  if (role === "ingress") {
    return startStrictPaymentIngress(config.inbound, config.outbound);
  }
  const registrarPublicKey = readFileSync(config.registrarPublicKeyFile);
  if (role === "recovery-checkpoint") {
    console.log(
      JSON.stringify({
        stateSha384: readStagingRecoveryStateSha384(
          config.database,
          registrarPublicKey,
        ),
      }),
    );
    return;
  }
  if (role === "backup-encrypted" || role === "restore-encrypted") {
    const encryption = config.recoveryEncryption;
    if (
      !encryption ||
      typeof encryption.keyFile !== "string" ||
      !isAbsolute(encryption.keyFile)
    )
      throw new Error(
        "Encrypted recovery requires an absolute backup key file",
      );
    const bytes = readFileSync(encryption.keyFile);
    let key;
    try {
      if (bytes.length !== 32)
        throw new Error(
          "Encrypted recovery requires a 32-byte backup key file",
        );
      key = createSecretKey(bytes);
    } finally {
      bytes.fill(0);
    }
    const backupKey = { id: encryption.keyId, key };
    const sha384 =
      role === "backup-encrypted"
        ? await createEncryptedStagingBackup(
            config.database,
            inputFile!,
            registrarPublicKey,
            backupKey,
          )
        : await restoreEncryptedStagingBackup(
            inputFile!,
            config.database,
            registrarPublicKey,
            config.recoveryBackupSha384 ?? "",
            backupKey,
            config.recoveryStateSha384 ?? "",
          );
    console.log(JSON.stringify({ sha384, keyId: backupKey.id }));
    return;
  }
  if (role === "backup") {
    const sha384 = await createStagingBackup(
      config.database,
      inputFile!,
      registrarPublicKey,
    );
    console.log(JSON.stringify({ sha384 }));
    return;
  }
  if (role === "restore") {
    const sha384 = await restoreStagingBackup(
      inputFile!,
      config.database,
      registrarPublicKey,
      config.recoveryBackupSha384 ?? "",
      config.recoveryStateSha384 ?? "",
    );
    console.log(JSON.stringify({ sha384 }));
    return;
  }
  const store = new StagingStore(config.database, registrarPublicKey);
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
    const trust = config.custodyAttestation;
    if (
      typeof trust?.publicKeyFile !== "string" ||
      !isAbsolute(trust.publicKeyFile)
    )
      throw new Error(
        "An absolute custody attestation public key file is required",
      );
    const provider = new ManagedBankProvider(
      config.subject,
      config.custodySocket,
      () => store.directory(),
      {
        deviceId: trust.deviceId,
        firmware: trust.firmware,
        publicKey: readFileSync(trust.publicKeyFile),
      },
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
      const reply = await sendStrictPayment(config.outbound, envelope);
      console.log(
        JSON.stringify({
          receipt: verifyStagingReceipt(
            store.directory(),
            request.instruction,
            reply,
          ),
        }),
      );
      return;
    }
    if (role === "receiver") {
      if (!config.expectedSender)
        throw new Error("Receiver requires its enrolled sender identity");
      if (!config.receiverAdmission)
        throw new Error(
          "Receiver requires independently approved writer admission",
        );
      store.directory().resolve(provider.subject, "settlement-receipt");
      store.activateReceiver(config.receiverAdmission);
      const receiver = await startStrictPaymentReceiver(
        config.inbound,
        (envelope: unknown) => {
          try {
            return Promise.resolve(
              receiveStagingEnvelope(
                store,
                provider,
                config.expectedSender,
                envelope,
              ),
            );
          } catch (error) {
            if (error instanceof ManagedCustodyError)
              console.warn(
                JSON.stringify({
                  event: "staging-custody-refused",
                  code: error.code,
                }),
              );
            throw error;
          }
        },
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
