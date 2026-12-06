import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, X509Certificate } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:tls";
import type { AddressInfo } from "node:net";
import { testCustody } from "./fixtures/staging-custody-fixture.js";
import { signStagingApproval } from "./fixtures/staging-fixture-sdk.js";
import { runStagingPayment } from "../examples/quantum-safe-payment/staging.js";
import type { StrictPaymentHop as PaymentHop } from "../packages/enterprise-blockchain/src/integrations/shared/payment-transport.js";
const run = promisify(execFile);

type PaymentHops = Record<
  "sender" | "ingressInbound" | "ingressOutbound" | "receiver",
  PaymentHop
>;

async function createHops(directory: string) {
  const fixture = (await import(
    new URL(
      "../examples/hybrid-kem-settlement/test-payment-hops.mjs",
      import.meta.url,
    ).href
  )) as {
    createTestPaymentHops: (directory: string) => PaymentHops & {
      renewLeaves(): PaymentHops;
      revokeOriginalLeaves(): void;
    };
  };
  return fixture.createTestPaymentHops(directory);
}

function submitPayment(config: string, request: string) {
  return run(process.execPath, [
    "--import",
    process.env.PAYMENT_TEST_TSX ?? "tsx",
    process.env.PAYMENT_TEST_ENTRY ?? "examples/quantum-safe-payment/index.ts",
    "--profile=cnsa-2.0",
    "--staging",
    "sender",
    config,
    request,
  ]);
}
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
    const hops = await createHops(dir);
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
          const { stdout } = await submitPayment(sender, request);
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
    await assert.rejects(submitPayment(badSender, freshRequest));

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

test("strict payment TLS rotates both hops and rejects retired credentials without posting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pay-rollover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fx = await testCustody(dir);
  const servers: Server[] = [];
  let configCount = 0;
  let posted = 0;
  const events: PaymentTlsEvidence[] = [];
  const warnings: string[] = [];
  const warn = console.warn.bind(console);
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warn(...args);
    warnings.push(args.map(String).join(" "));
  });
  const info = console.info.bind(console);
  t.mock.method(console, "info", (...args: unknown[]) => {
    info(...args);
    if (
      typeof args[0] === "string" &&
      args[0].startsWith('{"event":"payment-tls",')
    )
      events.push(JSON.parse(args[0]) as PaymentTlsEvidence);
  });

  function json(value: unknown) {
    const file = join(dir, "rollover-" + ++configCount + ".json");
    writeFileSync(file, JSON.stringify(value));
    return file;
  }
  function payment(nonce: string) {
    const instruction = { ...fx.instruction, nonce };
    return json({
      instruction,
      approvals: fx.officers.map((subject) =>
        signStagingApproval(fx.store, fx.provider(subject), instruction),
      ),
    });
  }
  function credentials(subject: string) {
    return {
      subject,
      database: fx.file,
      registrarPublicKeyFile: join(dir, "registrar.pub"),
      custodySocket: join(dir, subject + ".sock"),
    };
  }
  function port(server: Server) {
    return (server.address() as AddressInfo).port;
  }
  async function track(role: "receiver" | "ingress", config: unknown) {
    const server = await runStagingPayment([role, json(config)]);
    assert.ok(server);
    servers.push(server);
    return server;
  }
  function backend(inbound: PaymentHop) {
    return track("receiver", {
      ...credentials("receiver"),
      expectedSender: "sender",
      inbound,
    });
  }
  function ingress(
    inbound: PaymentHop,
    outbound: PaymentHop,
    receiver: Server,
  ) {
    return track("ingress", {
      inbound,
      outbound: { ...outbound, port: port(receiver) },
    });
  }
  async function route(hops: PaymentHops) {
    const receiver = await backend(hops.receiver);
    const proxy = await ingress(
      hops.ingressInbound,
      hops.ingressOutbound,
      receiver,
    );
    return { receiver, proxy };
  }
  async function drain() {
    // The ingress closes first, so no new submissions reach the receiver.
    for (const server of servers.splice(0).reverse()) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      assert.equal(server.listening, false);
    }
  }
  function submit(hop: PaymentHop, proxy: Server, request: string) {
    return submitPayment(
      json({
        ...credentials("sender"),
        outbound: { ...hop, port: port(proxy) },
      }),
      request,
    );
  }
  function balances() {
    assert.equal(
      fx.store.balance("eur-clearing"),
      posted * fx.instruction.cents,
    );
    assert.equal(
      fx.store.balance("sender"),
      100000 - posted * fx.instruction.cents,
    );
    assert.equal(fx.store.balance("other-clearing"), 0);
  }
  async function denied(
    label: string,
    sender: PaymentHop,
    proxy: Server,
    reason?: RegExp,
  ) {
    const from = warnings.length;
    await assert.rejects(submit(sender, proxy, payment("refused-" + label)));
    if (reason) assert.match(warnings.slice(from).join("\n"), reason);
    balances();
    t.diagnostic("rollover refusal before posting: " + label);
  }
  async function admitted(
    phase: string,
    hops: PaymentHops,
    proxy: Server,
    request: string,
  ) {
    events.length = 0;
    const { stdout } = await submit(hops.sender, proxy, request);
    const client = stdout
      .trim()
      .split(/\r?\n/)
      .map(
        (line) => JSON.parse(line) as PaymentTlsEvidence & { receipt?: string },
      );
    const firstHop = client.find((event) => event.event === "payment-tls");
    assert.ok(firstHop);
    const expected = [
      [hops.sender, hops.ingressInbound, "sslserver"],
      [hops.ingressInbound, hops.sender, "sslclient"],
      [hops.ingressOutbound, hops.receiver, "sslserver"],
      [hops.receiver, hops.ingressOutbound, "sslclient"],
    ] as const;
    assert.equal(events.length, 3);
    for (const [local, peer, purpose] of expected) {
      const localSha384 = certificateDigest(local.certFile);
      const event: PaymentTlsEvidence | undefined = [firstHop, ...events].find(
        (entry) => entry.localSha384 === localSha384,
      );
      assert.ok(event, "missing authenticated endpoint " + local.certFile);
      assert.equal(event.peerSha384, certificateDigest(peer.certFile));
      assert.equal(event.anchorSha384, certificateDigest(local.caFile));
      assert.equal(event.crlSha384, sha384(readFileSync(local.crlFile)));
      assert.equal(event.purpose, purpose);
      assert.equal(event.status, "current-signed-crl");
    }
    t.diagnostic(
      JSON.stringify({
        event: "payment-tls-rollover",
        phase,
        endpoints: [firstHop, ...events].map(
          ({ purpose, localSha384, peerSha384, anchorSha384, crlSha384 }) => ({
            purpose,
            localSha384,
            peerSha384,
            anchorSha384,
            crlSha384,
          }),
        ),
      }),
    );
    const receipt = client.at(-1)?.receipt;
    assert.ok(receipt);
    assert.match(receipt, /^[a-f0-9]{96}$/);
    return receipt;
  }

  try {
    const current = join(dir, "initial-pki");
    const replacement = join(dir, "replacement-pki");
    mkdirSync(current);
    mkdirSync(replacement);
    const original = await createHops(current);
    const oldEdgeStatus = readFileSync(original.ingressInbound.crlFile);
    const oldBackendStatus = readFileSync(original.receiver.crlFile);
    const alternate = await createHops(replacement);
    const before = await route(original);
    const existing = payment("before-rollover");
    const receipt = await admitted("initial", original, before.proxy, existing);
    posted++;
    balances();

    const originalEdge = join(current, "prior-edge.pem");
    copyFileSync(original.sender.caFile, originalEdge);
    copyFileSync(alternate.sender.caFile, original.sender.caFile + ".next");
    renameSync(original.sender.caFile + ".next", original.sender.caFile);
    await denied(
      "live-trust-anchor-replacement",
      { ...original.sender, caFile: originalEdge },
      before.proxy,
    );
    await drain();
    renameSync(originalEdge, original.sender.caFile);

    const renewed = original.renewLeaves();
    original.revokeOriginalLeaves();
    const leafRotation = await route(renewed);
    const leafOrder = payment("after-leaf-rollover");
    const leafReceipt = await admitted(
      "leaf",
      renewed,
      leafRotation.proxy,
      leafOrder,
    );
    posted++;
    balances();
    await denied("revoked-sender", original.sender, leafRotation.proxy);
    await denied(
      "revoked-ingress",
      renewed.sender,
      await ingress(
        original.ingressInbound,
        renewed.ingressOutbound,
        leafRotation.receiver,
      ),
    );
    await denied(
      "revoked-proxy",
      renewed.sender,
      await ingress(
        renewed.ingressInbound,
        original.ingressOutbound,
        leafRotation.receiver,
      ),
    );
    await denied(
      "revoked-receiver",
      renewed.sender,
      await ingress(
        renewed.ingressInbound,
        renewed.ingressOutbound,
        await backend(original.receiver),
      ),
    );
    await drain();

    const unapproved =
      /CRL does not match the independently approved SHA-384 digest/;
    function publishStatus(file: string, bytes: Buffer) {
      const next = file + ".next";
      writeFileSync(next, bytes, { flag: "wx", mode: 0o600 });
      renameSync(next, file);
    }
    // The client keeps its own current copy so the ingress must enforce its
    // independent approval even when its distribution file has changed.
    const edgeStatus = readFileSync(renewed.ingressInbound.crlFile);
    const senderStatus = join(dir, "sender-current.crl");
    publishStatus(senderStatus, edgeStatus);
    const retiredSender = { ...original.sender, crlFile: senderStatus };
    const edgeCheck = await route(renewed);
    publishStatus(renewed.ingressInbound.crlFile, oldEdgeStatus);
    await denied(
      "superseded-edge-status",
      retiredSender,
      edgeCheck.proxy,
      unapproved,
    );
    await drain();
    const edgeRestart = await route(renewed);
    await denied(
      "superseded-edge-status-after-restart",
      retiredSender,
      edgeRestart.proxy,
      unapproved,
    );
    publishStatus(renewed.ingressInbound.crlFile, edgeStatus);
    assert.equal(
      await admitted(
        "edge-status-recovered",
        renewed,
        edgeRestart.proxy,
        leafOrder,
      ),
      leafReceipt,
    );
    balances();
    await drain();

    const backendStatus = readFileSync(renewed.receiver.crlFile);
    const proxyStatus = join(dir, "proxy-current.crl");
    publishStatus(proxyStatus, backendStatus);
    const retiredProxy = { ...original.ingressOutbound, crlFile: proxyStatus };
    const backendCheck = await backend(renewed.receiver);
    const relayCheck = await ingress(
      renewed.ingressInbound,
      retiredProxy,
      backendCheck,
    );
    publishStatus(renewed.receiver.crlFile, oldBackendStatus);
    await denied(
      "superseded-backend-status",
      renewed.sender,
      relayCheck,
      unapproved,
    );
    await drain();
    const backendRestart = await backend(renewed.receiver);
    const relayRestart = await ingress(
      renewed.ingressInbound,
      retiredProxy,
      backendRestart,
    );
    await denied(
      "superseded-backend-status-after-restart",
      renewed.sender,
      relayRestart,
      unapproved,
    );
    publishStatus(renewed.receiver.crlFile, backendStatus);
    const relayRecovered = await ingress(
      renewed.ingressInbound,
      renewed.ingressOutbound,
      backendRestart,
    );
    assert.equal(
      await admitted(
        "backend-status-recovered",
        renewed,
        relayRecovered,
        leafOrder,
      ),
      leafReceipt,
    );
    balances();
    await drain();

    const issuerRotation = await route(alternate);
    await admitted(
      "issuer",
      alternate,
      issuerRotation.proxy,
      payment("after-issuer-rollover"),
    );
    posted++;
    balances();
    await denied("retired-edge-issuer", renewed.sender, issuerRotation.proxy);
    await denied(
      "retired-backend-issuer",
      alternate.sender,
      await ingress(
        alternate.ingressInbound,
        renewed.ingressOutbound,
        issuerRotation.receiver,
      ),
    );
    assert.equal(
      await admitted("replay", alternate, issuerRotation.proxy, existing),
      receipt,
    );
    balances();
    t.diagnostic(
      "leaf and direct-issuer rollover authenticated both TLS hops and preserved the original receipt",
    );
  } finally {
    try {
      await drain();
    } finally {
      fx.close();
    }
  }
});

interface PaymentTlsEvidence {
  event: string;
  localSha384?: string;
  peerSha384?: string;
  anchorSha384?: string;
  crlSha384?: string;
  purpose?: string;
  status?: string;
}

function sha384(contents: Buffer) {
  return createHash("sha384").update(contents).digest("hex");
}

function certificateDigest(file: string) {
  return sha384(new X509Certificate(readFileSync(file)).raw);
}
