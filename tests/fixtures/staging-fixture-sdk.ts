import { readFileSync } from "node:fs";
import { join } from "node:path";

const sdkName = "@psavelis/enterprise-blockchain/mpc";
const sdk: typeof import("../../modules/mpc/src/index.js") =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(
        sdkName
      )) as typeof import("../../modules/mpc/src/index.js"))
    : await import("../../modules/mpc/src/index.js");
export const {
  MlDsaSigner,
  BankKeyDirectory,
  KyberKem,
  encodeBankKeyRecord,
  encodeManagedCustodyReceipt,
  ManagedBankProvider,
  ManagedCustodyError,
  archiveCnsaPayment,
  readCnsaPaymentArchive,
  rekeyCnsaPaymentArchive,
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
  stagingAccountBytes,
  encodeStagingPolicy,
} = sdk;
export type {
  BankKey,
  BankKeyPurpose,
  BankKeyRecord,
  ManagedCustodyRequest,
  StagingInstruction,
  StagingPolicy,
  StagingApproval,
  StagingAccount,
} from "../../modules/mpc/src/index.js";

export type FixtureCustodyFault =
  | "missing"
  | "result"
  | "revision"
  | "replay"
  | "rejected"
  | "malformed"
  | "empty-signature"
  | "timeout";

export function fixtureCustodyConfig(dir: string, subject: string) {
  return {
    deviceId: "fixture-device-" + subject,
    firmware: "fixture-firmware-v1",
    publicKeyFile: join(dir, subject + ".custody.pub"),
  };
}

export function fixtureCustodyTrust(dir: string, subject: string) {
  const { deviceId, firmware, publicKeyFile } = fixtureCustodyConfig(
    dir,
    subject,
  );
  return { deviceId, firmware, publicKey: readFileSync(publicKeyFile) };
}
