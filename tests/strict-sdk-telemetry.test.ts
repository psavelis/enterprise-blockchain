import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createNoopMeter,
  metrics,
  ProxyTracer,
  trace,
} from "@opentelemetry/api";
import test from "node:test";
import {
  createMeter,
  createTracer,
  isTelemetryEnabled,
  withSpan,
  withSpanSync,
} from "../packages/enterprise-blockchain/src/shared/telemetry.js";

test("strict SDK refuses OTLP and keeps instrumentation off global providers", async (t) => {
  const profile = process.env.PAYMENT_PROFILE;
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const externalTracer = new ProxyTracer(
    { getDelegateTracer: () => undefined },
    "outside",
  );
  const externalMeter = createNoopMeter();
  const globalTracer = t.mock.fn(() => externalTracer);
  const globalMeter = t.mock.fn(() => externalMeter);
  const startSpan = t.mock.method(externalTracer, "startSpan");
  const startActiveSpan = t.mock.method(externalTracer, "startActiveSpan");
  assert.ok(trace.setGlobalTracerProvider({ getTracer: globalTracer }));
  assert.ok(metrics.setGlobalMeterProvider({ getMeter: globalMeter }));
  try {
    process.env.PAYMENT_PROFILE = "cnsa-2.0";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://example.invalid:4318";
    await assert.rejects(
      import("../packages/enterprise-blockchain/src/shared/telemetry-sdk.js"),
      /OpenTelemetry export is unavailable in the strict payment profile/,
    );
    assert.equal(isTelemetryEnabled(), false);
    assert.equal(
      createTracer("strict").startSpan("order").isRecording(),
      false,
    );
    createMeter("strict").createCounter("refused").add(1);
    await withSpan(externalTracer, "async", (span) => {
      assert.equal(span.isRecording(), false);
      return Promise.resolve();
    });
    withSpanSync(externalTracer, "sync", (span) => {
      assert.equal(span.isRecording(), false);
    });
    assert.equal(globalTracer.mock.callCount(), 0);
    assert.equal(globalMeter.mock.callCount(), 0);
    assert.equal(startSpan.mock.callCount(), 0);
    assert.equal(startActiveSpan.mock.callCount(), 0);

    process.env.PAYMENT_PROFILE = "commercial";
    assert.equal(isTelemetryEnabled(), true);
    assert.equal(createTracer("commercial"), externalTracer);
    assert.equal(createMeter("commercial"), externalMeter);
    assert.equal(globalTracer.mock.callCount(), 1);
    assert.equal(globalMeter.mock.callCount(), 1);
  } finally {
    trace.disable();
    metrics.disable();
    if (profile === undefined) delete process.env.PAYMENT_PROFILE;
    else process.env.PAYMENT_PROFILE = profile;
    if (endpoint === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
  }
});

test("strict staging CLI refuses configured OTLP export before opening its role configuration", () => {
  const env = {
    ...process.env,
    PAYMENT_PROFILE: "cnsa-2.0",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://example.invalid:4318",
  };
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "examples/quantum-safe-payment/index.ts",
      "--profile=cnsa-2.0",
      "--staging",
      "ingress",
      "unused.json",
    ],
    { env, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /OpenTelemetry export is unavailable in the strict payment profile/,
  );
});
