import assert from "node:assert/strict";
import { test } from "node:test";
import { FabricConnectionFactory } from "../../modules/integrations/fabric-gateway/src/index";
import { BesuProviderFactory } from "../../modules/integrations/besu-client/src/index";
import {
  CordaFlowInvoker,
  CordaRequestBuilder,
} from "../../modules/integrations/corda-gateway/src/index";
import { ledgerPaymentProfile } from "../../modules/integrations/shared/src/payment-transport";

test("unqualified ledger transports refuse strict payment connections before I/O", async () => {
  const paymentProfile = "cnsa-2.0" as const;
  await assert.rejects(
    new FabricConnectionFactory().createGrpcClient({
      paymentProfile,
      mspId: "bank",
      channelName: "bank",
      chaincodeName: "bank",
      peerEndpoint: "127.0.0.1:1",
      tlsCertPath: "missing",
      identityCertPath: "missing",
      privateKeyPath: "missing",
    }),
    /@grpc\/grpc-js/,
  );
  assert.throws(
    () =>
      new BesuProviderFactory().createProvider({
        paymentProfile,
        rpcUrl: "http://localhost:1",
        chainId: 1,
        contractAddress: "unused",
      }),
    /ethers JsonRpcProvider/,
  );
  const request = new CordaRequestBuilder().buildIssueClearanceRequest(
    {
      paymentProfile,
      baseUrl: "https://example.invalid",
      network: "test",
      bearerToken: "unused",
      timeoutMs: 50,
    },
    {
      providerId: "test",
      facility: "test",
      jurisdiction: "US",
      requiredCredentials: [],
      scheduledAt: "test",
      approved: true,
      reasons: [],
    },
  );
  assert.equal(request.paymentProfile, paymentProfile);
  await assert.rejects(
    new CordaFlowInvoker().invokeFlow(request),
    /fetch dispatcher/,
  );
  assert.deepEqual(ledgerPaymentProfile(undefined), {});
  assert.throws(
    () => ledgerPaymentProfile("typo"),
    /Unknown ledger payment profile/,
  );
});
