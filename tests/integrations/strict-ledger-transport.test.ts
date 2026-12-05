import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
test("a process-wide strict policy also blocks directly constructed commercial clients", () => {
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
  } finally {
    if (previous === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = previous;
  }
});
