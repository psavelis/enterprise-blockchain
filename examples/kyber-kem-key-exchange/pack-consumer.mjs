import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const workspace = "@psavelis/enterprise-blockchain";
const consumer = mkdtempSync(join(tmpdir(), "pq-sdk-consumer-"));
try {
  execFileSync("npm", ["run", "prepublishOnly", "-w", workspace], {
    cwd: root,
    stdio: "inherit",
  });
  const pack = execFileSync(
    "npm",
    ["pack", "-w", workspace, "--pack-destination", consumer, "--json"],
    { cwd: root, encoding: "utf8" },
  );
  const [{ filename }] = JSON.parse(pack);
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      name: "local-pq-consumer",
      private: true,
      type: "module",
    }),
  );
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "./" + filename],
    { cwd: consumer, stdio: "inherit" },
  );
  copyFileSync(
    new URL("./consumer-check.mjs", import.meta.url),
    join(consumer, "consumer-check.mjs"),
  );
  execFileSync(process.execPath, ["consumer-check.mjs"], {
    cwd: consumer,
    stdio: "inherit",
  });
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
