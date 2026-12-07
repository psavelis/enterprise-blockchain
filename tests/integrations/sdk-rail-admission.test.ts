import assert from "node:assert/strict";
import test from "node:test";
import type { Gateway } from "@hyperledger/fabric-gateway";
import type { NonceManager } from "ethers";
import type { PaymentTransportIdentity } from "../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js";
import type { IBesuProviderFactory } from "../../packages/enterprise-blockchain/src/integrations/besu-client/ports.js";

const packed = process.env.PAYMENT_PACKED_SDK === "1";
const sdk = "@psavelis/enterprise-blockchain";
const {
  BesuEthersClientSketch,
  BesuGasEstimator,
  BesuHealthChecker,
  BesuProviderFactory,
  BesuTransactionSender,
  CordaFlowInvoker,
  FabricConnectionFactory,
  FabricGatewayFactory,
} = packed
  ? ((await import(
      sdk + "/integrations"
    )) as typeof import("../../packages/enterprise-blockchain/src/integrations/index.js"))
  : await import("../../packages/enterprise-blockchain/src/integrations/index.js");
const { createPaymentTransportServer } = packed
  ? ((await import(
      sdk + "/payment-transport"
    )) as typeof import("../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js"))
  : await import("../../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js");

test("public strict SDK refuses Fabric credentials, Besu RPC and Corda flows before effects", async (t) => {
  const previous = process.env.PAYMENT_PROFILE;
  const fabric = new FabricConnectionFactory();
  const fabricGateway = new FabricGatewayFactory(fabric);
  const getNetwork = t.mock.fn();
  const nativeGateway = { getNetwork } as unknown as Gateway;
  const estimateGas = t.mock.fn(() => Promise.resolve(123n));
  const getBlockNumber = t.mock.fn(() => Promise.resolve(5));
  const getNetworkInfo = t.mock.fn(() => Promise.resolve({ chainId: 1n }));
  const provider = { estimateGas, getBlockNumber, getNetwork: getNetworkInfo };
  const createProvider = t.mock.fn(() => provider);
  const providerFactory = { createProvider } as unknown as IBesuProviderFactory;
  const estimator = new BesuGasEstimator(providerFactory);
  const checker = new BesuHealthChecker(providerFactory);
  const client = new BesuEthersClientSketch();
  client.createProvider =
    createProvider as unknown as typeof client.createProvider;
  const submit = t.mock.fn(() => Promise.resolve({ hash: "synthetic" }));
  const signer = { sendTransaction: submit } as unknown as NonceManager;
  const fetch = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(new Response("{}")),
  );
  const fabricConfig = {
    peerEndpoint: "127.0.0.1:1",
    mspId: "fixture",
    channelName: "fixture",
    chaincodeName: "fixture",
    tlsCertPath: "unused",
    identityCertPath: "unused",
    privateKeyPath: "unused",
  };
  const besuConfig = {
    rpcUrl: "https://example.invalid",
    chainId: 1,
    contractAddress: "unused",
  };
  const cordaRequest = {
    url: "https://example.invalid",
    method: "POST" as const,
    headers: {},
    body: "{}",
    timeoutMs: 50,
  };
  const refused = /strict payment connection refused/;
  try {
    for (const mode of ["explicit", "process"] as const) {
      process.env.PAYMENT_PROFILE =
        mode === "explicit" ? "commercial" : "cnsa-2.0";
      const paymentProfile: "commercial" | "cnsa-2.0" =
        mode === "explicit" ? "cnsa-2.0" : "commercial";
      const fabricProfile = { ...fabricConfig, paymentProfile };
      const besuProfile = { ...besuConfig, paymentProfile };
      await assert.rejects(fabric.createGrpcClient(fabricProfile), refused);
      await assert.rejects(fabric.createIdentity(fabricProfile), refused);
      await assert.rejects(fabric.createSigner(fabricProfile), refused);
      await assert.rejects(fabricGateway.createGateway(fabricProfile), refused);
      assert.throws(
        () => fabricGateway.getContract(nativeGateway, fabricProfile),
        refused,
      );
      assert.throws(
        () => new BesuProviderFactory().createSigner(besuProfile),
        refused,
      );
      await assert.rejects(estimator.estimateGas(besuProfile, {}), refused);
      await assert.rejects(client.estimateGas(besuProfile, {}), refused);
      const health = await checker.checkHealth(besuProfile);
      assert.equal(health.healthy, false);
      assert.match(health.error ?? "", refused);
      await assert.rejects(
        new CordaFlowInvoker().invokeFlow({ ...cordaRequest, paymentProfile }),
        refused,
      );
    }
    await assert.rejects(
      new BesuTransactionSender().sendTransaction(signer, {}),
      refused,
    );
    for (const effect of [
      getNetwork,
      createProvider,
      estimateGas,
      getBlockNumber,
      getNetworkInfo,
      submit,
      fetch,
    ]) {
      assert.equal(effect.mock.callCount(), 0);
    }
    process.env.PAYMENT_PROFILE = "commercial";
    assert.equal(await estimator.estimateGas(besuConfig, {}), 123n);
    assert.equal((await checker.checkHealth(besuConfig)).healthy, true);
    assert.equal(
      await new BesuTransactionSender().sendTransaction(signer, {}),
      "synthetic",
    );
  } finally {
    if (previous === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = previous;
  }
});

test("strict SDK refuses both creating and dispatching a commercial TLS listener", (t) => {
  const previous = process.env.PAYMENT_PROFILE;
  const identity = { peerDnsName: "fixture.test" } as PaymentTransportIdentity;
  const admitted = t.mock.fn();
  process.env.PAYMENT_PROFILE = "commercial";
  const commercial = createPaymentTransportServer(identity, admitted);
  try {
    for (const profile of ["cnsa-2.0", "unknown"]) {
      process.env.PAYMENT_PROFILE = profile;
      assert.throws(
        () => createPaymentTransportServer(identity, admitted),
        /strict payment profile|Unknown configured payment profile/,
      );
      const destroy = t.mock.fn();
      commercial.emit("secureConnection", { destroy });
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(admitted.mock.callCount(), 0);
    }
  } finally {
    if (previous === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = previous;
  }
});
