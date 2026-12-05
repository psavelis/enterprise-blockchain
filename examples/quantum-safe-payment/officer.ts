/** Run on an officer's workstation. Only the public credential and detached approval go to settlement. */
import { readFileSync, writeFileSync } from "node:fs";
import {
  MlDsaSigner,
  paymentOrderBytes,
  type PaymentOrder,
} from "../../modules/mpc/src/index";
const [operation, id, file] = process.argv.slice(2);
if (!id || !file)
  throw new Error("Expected issue|approve OFFICER PRIVATE_KEY_FILE");
const dsa = new MlDsaSigner();
if (operation === "issue") {
  const key = dsa.generateKeyPair("ml-dsa-65");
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
    paymentOrderBytes(order),
    readFileSync(file),
    "ml-dsa-65",
  ).signature;
  console.log(
    JSON.stringify({
      officer: id,
      signature: Buffer.from(signature).toString("base64"),
    }),
  );
} else throw new Error("Expected issue or approve");
