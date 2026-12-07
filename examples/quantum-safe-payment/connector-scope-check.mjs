import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const rail = process.argv[2];
const transport = {
  fabric: async (sdk, paymentProfile) =>
    new sdk.FabricConnectionFactory().createGrpcClient({
      paymentProfile,
      peerEndpoint: "127.0.0.1:1",
      mspId: "fixture",
      channelName: "fixture",
      chaincodeName: "fixture",
      tlsCertPath: "/fixture/no-credentials",
      identityCertPath: "/fixture/no-credentials",
      privateKeyPath: "/fixture/no-credentials",
    }),
  besu: async (sdk, paymentProfile) =>
    new sdk.BesuProviderFactory().createProvider({
      paymentProfile,
      rpcUrl: "invalid-fixture-url",
      chainId: 1,
      contractAddress: "fixture",
    }),
  corda: async (sdk, paymentProfile) =>
    new sdk.CordaFlowInvoker().invokeFlow({
      paymentProfile,
      url: "invalid-fixture-url",
      method: "POST",
      headers: {},
      body: "{}",
      timeoutMs: 50,
    }),
};
const otherPeers = {
  fabric: ["ethers"],
  besu: ["@grpc/grpc-js", "@hyperledger/fabric-gateway"],
  corda: ["ethers", "@grpc/grpc-js", "@hyperledger/fabric-gateway"],
};

assert.ok(Object.hasOwn(transport, rail), "Select one connector");
const name = "@psavelis/enterprise-blockchain/integrations/" + rail;
const fromConnector = createRequire(import.meta.resolve(name));
for (const peer of [...otherPeers[rail], "@opentelemetry/sdk-node"]) {
  assert.throws(() => fromConnector.resolve(peer), {
    code: "MODULE_NOT_FOUND",
  });
}
process.env.PAYMENT_PROFILE = "commercial";
const sdk = await import(name);
const strictRefusal = /strict payment connection refused/;
await assert.rejects(transport[rail](sdk, "cnsa-2.0"), strictRefusal);
process.env.PAYMENT_PROFILE = "cnsa-2.0";
await assert.rejects(transport[rail](sdk, "commercial"), strictRefusal);

const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
delete dependencies["@psavelis/enterprise-blockchain"];
console.log(
  JSON.stringify({
    connector: rail,
    peers: dependencies,
    strictRefusalModes: 2,
  }),
);
