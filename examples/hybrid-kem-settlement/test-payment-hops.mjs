import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testCertificateAuthority } from "./test-certificate-authority.mjs";

let fixtureRuntimeSha384;

// The loopback fixture controls both distribution and the independent approval path.
export function approveTestCrl({ crlFile, crlSha384File }) {
  const digest = createHash("sha384")
    .update(readFileSync(crlFile))
    .digest("hex");
  const next = crlSha384File + ".next";
  writeFileSync(next, digest + "\n", { flag: "wx", mode: 0o600 });
  renameSync(next, crlSha384File);
}

// Generates throwaway identities solely for the loopback integration checks.
export function createTestPaymentHops(directory) {
  fixtureRuntimeSha384 ??= createHash("sha384")
    .update(readFileSync(process.execPath))
    .digest("hex");
  const executable = realpathSync(
    execFileSync(
      "sh",
      ["-c", 'command -v "$1"', "sh", process.env.PAYMENT_OPENSSL ?? "openssl"],
      { encoding: "utf8" },
    ).trim(),
  );
  const certificateVerifier = {
    executable,
    sha384: createHash("sha384").update(readFileSync(executable)).digest("hex"),
  };
  const { createCa, issue, openssl } = testCertificateAuthority(
    directory,
    executable,
    () => 1,
  );
  const approvalDirectory = join(directory, "approved-status");
  mkdirSync(approvalDirectory, { mode: 0o700 });
  const crlFile = (ca) => join(directory, ca + ".crl");
  const crlSha384File = (ca) => join(approvalDirectory, ca + ".sha384");
  function makeHop(ca, local, peer) {
    return {
      profile: "cnsa-2.0",
      host: "127.0.0.1",
      port: 0,
      peerName: peer + ".test",
      certFile: join(directory, local + ".pem"),
      keyFile: join(directory, local + ".key"),
      caFile: join(directory, ca + ".pem"),
      crlFile: crlFile(ca),
      crlSha384File: crlSha384File(ca),
      runtimeSha384: fixtureRuntimeSha384,
      certificateVerifier,
    };
  }
  const pairs = [
    ["edge", "sender", "ingress"],
    ["internal", "proxy", "receiver"],
  ];
  function publishCrl(ca) {
    openssl(
      "ca",
      "-batch",
      "-config",
      ca + ".cnf",
      "-gencrl",
      "-out",
      ca + ".crl.next",
    );
    renameSync(join(directory, ca + ".crl.next"), crlFile(ca));
    approveTestCrl({ crlFile: crlFile(ca), crlSha384File: crlSha384File(ca) });
  }
  function issueHops(suffix) {
    for (const [ca, client, service] of pairs) {
      issue(ca, client + suffix, client + ".test", "clientAuth");
      issue(ca, service + suffix, service + ".test", "serverAuth");
    }
    return {
      sender: makeHop("edge", "sender" + suffix, "ingress"),
      ingressInbound: makeHop("edge", "ingress" + suffix, "sender"),
      ingressOutbound: makeHop("internal", "proxy" + suffix, "receiver"),
      receiver: makeHop("internal", "receiver" + suffix, "proxy"),
    };
  }
  for (const [ca] of pairs) createCa(ca);
  const original = issueHops("");
  for (const [ca] of pairs) publishCrl(ca);
  return {
    ...original,
    issue,
    openssl,
    renewLeaves: () => issueHops("-renewed"),
    revokeOriginalLeaves() {
      for (const [ca, client, service] of pairs) {
        for (const leaf of [client, service])
          openssl(
            "ca",
            "-batch",
            "-config",
            ca + ".cnf",
            "-revoke",
            leaf + ".pem",
          );
        publishCrl(ca);
      }
    },
  };
}
