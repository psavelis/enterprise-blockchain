import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:tls";
import type { AddressInfo } from "node:net";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import { signStagingApproval } from "./fixtures/staging-fixture-sdk.js";
import { runStagingPayment } from "../examples/quantum-safe-payment/staging.js";
import type { StrictPaymentHop as PaymentHop } from "../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js";
const run = promisify(execFile);
test("staging CLI credits eight authorized payments through the ingress and its separately trusted backend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pay-load-"));
  const fx = await testCustody(dir);
  const services: Server[] = [];
  function json(name: string, value: unknown) {
    const path = join(dir, name + ".json");
    writeFileSync(path, JSON.stringify(value));
    return path;
  }
  try {
    const fixtureUrl = new URL(
      "../examples/hybrid-kem-settlement/test-payment-hops.mjs",
      import.meta.url,
    );
    const fixture = (await import(fixtureUrl.href)) as {
      createTestPaymentHops: (
        dir: string,
      ) => Record<
        "sender" | "ingressInbound" | "ingressOutbound" | "receiver",
        PaymentHop
      >;
    };
    const hops = fixture.createTestPaymentHops(dir);
    const config = (subject: string) => ({
      subject,
      database: fx.file,
      registrarPublicKeyFile: join(dir, "registrar.pub"),
      custodySocket: join(dir, subject + ".sock"),
    });
    const receiver = await runStagingPayment([
      "receiver",
      json("receiver", {
        ...config("receiver"),
        inbound: hops.receiver,
        expectedSender: "sender",
      }),
    ]);
    assert.ok(receiver);
    services.push(receiver);
    hops.ingressOutbound.port = (receiver.address() as AddressInfo).port;
    const proxy = await runStagingPayment([
      "ingress",
      json("ingress", {
        inbound: hops.ingressInbound,
        outbound: hops.ingressOutbound,
      }),
    ]);
    assert.ok(proxy);
    services.push(proxy);
    hops.sender.port = (proxy.address() as AddressInfo).port;
    const sender = json("sender", {
      ...config("sender"),
      outbound: hops.sender,
    });
    const count = 8,
      concurrency = 4,
      payloadBytes: number[] = [];
    const requests = Array.from({ length: count }, (_, i) => {
      const instruction = { ...fx.instruction, nonce: "load-" + i };
      return json("transfer-" + i, {
        instruction,
        approvals: fx.officers.map((s) =>
          signStagingApproval(fx.store, fx.provider(s), instruction),
        ),
      });
    });
    const start = performance.now();
    for (let i = 0; i < count; i += concurrency)
      await Promise.all(
        requests.slice(i, i + concurrency).map(async (request) => {
          const { stdout } = await run(process.execPath, [
            "--import",
            process.env.PAYMENT_TEST_TSX ?? "tsx",
            process.env.PAYMENT_TEST_ENTRY ??
              "examples/quantum-safe-payment/index.ts",
            "--profile=cnsa-2.0",
            "--staging",
            "sender",
            sender,
            request,
          ]);
          const events = stdout
            .trim()
            .split(/\r?\n/)
            .map(
              (s) =>
                JSON.parse(s) as {
                  event?: string;
                  bytes?: number;
                  receipt?: string;
                },
            );
          assert.match(events.at(-1)?.receipt ?? "", /^[0-9a-f]{96}$/);
          const size = events.find(
            (e) => e.event === "staging-envelope",
          )?.bytes;
          assert.ok(size);
          payloadBytes.push(size);
        }),
      );
    const runtimeMs = performance.now() - start;
    // Send a fresh, correctly approved payment through a proxy targeting the
    // wrong backend name. Retrying this as a previously posted nonce would not
    // demonstrate that the backend refused the first posting.
    const misrouted = await runStagingPayment([
      "ingress",
      json("wrong-ingress", {
        inbound: hops.ingressInbound,
        outbound: { ...hops.ingressOutbound, peerName: "other-bank.test" },
      }),
    ]);
    assert.ok(misrouted);
    services.push(misrouted);
    const badSender = json("wrong-sender", {
      ...config("sender"),
      outbound: {
        ...hops.sender,
        port: (misrouted.address() as AddressInfo).port,
      },
    });
    const freshInstruction = { ...fx.instruction, nonce: "backend-refusal" };
    const freshRequest = json("refused-transfer", {
      instruction: freshInstruction,
      approvals: fx.officers.map((s) =>
        signStagingApproval(fx.store, fx.provider(s), freshInstruction),
      ),
    });
    await assert.rejects(
      run(process.execPath, [
        "--import",
        process.env.PAYMENT_TEST_TSX ?? "tsx",
        process.env.PAYMENT_TEST_ENTRY ??
          "examples/quantum-safe-payment/index.ts",
        "--profile=cnsa-2.0",
        "--staging",
        "sender",
        badSender,
        freshRequest,
      ]),
    );

    assert.equal(
      fx.store.balance("eur-clearing"),
      count * fx.instruction.cents,
    );
    assert.equal(fx.store.balance("other-clearing"), 0);
    assert.equal(
      fx.store.balance("sender"),
      100000 - count * fx.instruction.cents,
    );
    console.info(
      JSON.stringify({
        workload:
          "individually approved EUR payments, two TLS connections and Unix-socket bank custody per transfer",
        count,
        concurrency,
        runtimeMs,
        envelopesBytes: payloadBytes,
        beneficiary: "eur-clearing",
        creditedCents: fx.store.balance("eur-clearing"),
      }),
    );
  } finally {
    await Promise.all(
      services.map(
        (s) => new Promise<void>((resolve) => s.close(() => resolve())),
      ),
    );
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
