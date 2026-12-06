const sdkName = "@psavelis/enterprise-blockchain/mpc";
const sdk: typeof import("../../modules/mpc/src/index.js") =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(
        sdkName
      )) as typeof import("../../modules/mpc/src/index.js"))
    : await import("../../modules/mpc/src/index.js");
export const {
  MlDsaSigner,
  KyberKem,
  encodeBankKeyRecord,
  ManagedBankProvider,
  createStagingEnvelope,
  receiveStagingEnvelope,
  signStagingApproval,
  StagingStore,
  createStagingBackup,
  createEncryptedStagingBackup,
  restoreStagingBackup,
  restoreEncryptedStagingBackup,
  verifyStagingReceipt,
  stagingAccountBytes,
  encodeStagingPolicy,
} = sdk;
export type {
  BankKey,
  BankKeyPurpose,
  BankKeyRecord,
  StagingInstruction,
  StagingPolicy,
  StagingApproval,
  StagingAccount,
} from "../../modules/mpc/src/index.js";
