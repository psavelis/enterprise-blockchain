import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Gateway } from "@hyperledger/fabric-gateway";
import { Interface, type InterfaceAbi, type NonceManager } from "ethers";
import { test } from "node:test";
import {
  FabricConnectionFactory,
  FabricGatewayFactory,
} from "../../modules/integrations/fabric-gateway/src/index";
import {
  BesuProviderFactory,
  BesuTransactionSender,
} from "../../modules/integrations/besu-client/src/index";
import { BesuProviderFactory as SdkBesuProviderFactory } from "../../packages/enterprise-blockchain/src/integrations/besu-client/index";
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

test("normal CLI rejects ambiguous profiles before a payment or local ceremony", () => {
  for (const [args, configured] of [
    [["--profile=cnsa-2.O"], undefined],
    [["--profile=cnsa-2.0", "--profile=commercial"], undefined],
    [["--staging", "sender", "unused"], undefined],
    [["--profile=cnsa-2.0", "--stage", "sender", "unused"], undefined],
    [["--profile=cnsa-2.0", "--staging", "--staging", "unused"], undefined],
    [["--profile=commercial"], "cnsa-2.0"],
    [[], "unknown"],
  ] as const) {
    const env = { ...process.env };
    if (configured) env.PAYMENT_PROFILE = configured;
    else delete env.PAYMENT_PROFILE;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "examples/quantum-safe-payment/index.ts", ...args],
      { env, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /payment profile|Payment profile|Pass --profile/,
    );
    assert.doesNotMatch(result.stdout, /Software bank directory|One posting/);
  }
});
test("a process-wide strict policy also blocks directly constructed commercial clients", async (t) => {
  const previous = process.env.PAYMENT_PROFILE;
  process.env.PAYMENT_PROFILE = "cnsa-2.0";
  try {
    assert.throws(
      () =>
        new BesuProviderFactory().createProvider({
          rpcUrl: "http://localhost:1",
          chainId: 1,
          contractAddress: "unused",
        }),
      /strict payment connection refused/,
    );
    const sendTransaction = t.mock.fn();
    await assert.rejects(
      new BesuTransactionSender().sendTransaction(
        { sendTransaction } as unknown as NonceManager,
        {},
      ),
      /strict payment connection refused/,
    );
    assert.equal(sendTransaction.mock.callCount(), 0);
    const getNetwork = t.mock.fn();
    assert.throws(
      () =>
        new FabricGatewayFactory(new FabricConnectionFactory()).getContract(
          { getNetwork } as unknown as Gateway,
          {
            mspId: "bank",
            channelName: "bank",
            chaincodeName: "bank",
            peerEndpoint: "127.0.0.1:1",
            tlsCertPath: "unused",
            identityCertPath: "unused",
            privateKeyPath: "unused",
          },
        ),
      /strict payment connection refused/,
    );
    assert.equal(getNetwork.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = previous;
  }
});

test("the SDK Besu contract ships the full ConsortiumOrderRegistry ABI", () => {
  const artifact = JSON.parse(
    readFileSync(
      new URL("../../contracts/ConsortiumOrderRegistry.json", import.meta.url),
      "utf8",
    ),
  ) as { abi: InterfaceAbi };
  const contract = new SdkBesuProviderFactory().createContract(
    {
      rpcUrl: "https://example.invalid",
      chainId: 1,
      contractAddress: "0x0000000000000000000000000000000000000001",
    },
    { provider: null },
  );
  assert.deepEqual(
    contract.interface.format(),
    new Interface(artifact.abi).format(),
  );
});
