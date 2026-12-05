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
  for (const [ca, client, service] of [
    ["edge", "sender", "ingress"],
    ["internal", "proxy", "receiver"],
  ]) {
    createCa(ca);
    issue(ca, client, client + ".test", "clientAuth");
    issue(ca, service, service + ".test", "serverAuth");
    openssl(
      "ca",
      "-batch",
      "-config",
      ca + ".cnf",
      "-gencrl",
      "-out",
      ca + ".crl",
    );
  }
  return {
    sender: makeHop("edge", "sender", "ingress"),
    ingressInbound: makeHop("edge", "ingress", "sender"),
    ingressOutbound: makeHop("internal", "proxy", "receiver"),
    receiver: makeHop("internal", "receiver", "proxy"),
    openssl,
  };
}
