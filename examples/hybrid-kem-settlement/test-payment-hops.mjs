import { renameSync } from "node:fs";
import { join } from "node:path";
import { testCertificateAuthority } from "./test-certificate-authority.mjs";

// Generates throwaway identities solely for the loopback integration checks.
export function createTestPaymentHops(directory) {
  const { createCa, issue, openssl } = testCertificateAuthority(
    directory,
    process.env.PAYMENT_OPENSSL ?? "openssl",
    () => 1,
  );
  function makeHop(ca, local, peer) {
    return {
      profile: "cnsa-2.0",
      host: "127.0.0.1",
      port: 0,
      peerName: peer + ".test",
      certFile: join(directory, local + ".pem"),
      keyFile: join(directory, local + ".key"),
      caFile: join(directory, ca + ".pem"),
      crlFile: join(directory, ca + ".crl"),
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
    renameSync(join(directory, ca + ".crl.next"), join(directory, ca + ".crl"));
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
