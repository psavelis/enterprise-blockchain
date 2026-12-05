/** Run on an officer's workstation. Only the public credential and detached approval go to settlement. */
import { readFileSync, writeFileSync } from "node:fs";
import type { PaymentOrder } from "../../modules/mpc/src/index";
const sdkName = "@psavelis/enterprise-blockchain/mpc";
const sdk: typeof import("../../modules/mpc/src/index") =
  process.env.PAYMENT_PACKED_SDK === "1"
    ? ((await import(sdkName)) as typeof import("../../modules/mpc/src/index"))
    : await import("../../modules/mpc/src/index");
const { MlDsaSigner, paymentOrderBytes, paymentProfile } = sdk;
const [operation, id, file, selected] = process.argv.slice(2);
const profile = paymentProfile(selected);
if (!id || !file)
  throw new Error("Expected issue|approve OFFICER PRIVATE_KEY_FILE");
const dsa = new MlDsaSigner();
if (operation === "issue") {
  const key = dsa.generateKeyPair(profile.signature);
  writeFileSync(file, Buffer.from(key.secretKey), { flag: "wx", mode: 0o600 });
  console.log(
    JSON.stringify({
      id,
      publicKey: Buffer.from(key.publicKey).toString("base64"),
    }),
  );
} else if (operation === "approve") {
  const order = JSON.parse(readFileSync(0, "utf8")) as PaymentOrder;
  const signature = dsa.sign(
    paymentOrderBytes(order, profile.name),
    readFileSync(file),
    profile.signature,
  ).signature;
  console.log(
    JSON.stringify({
      officer: id,
      signature: Buffer.from(signature).toString("base64"),
    }),
  );
} else throw new Error("Expected issue or approve");
