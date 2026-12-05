import { test, expect, type APIRequestContext } from "@playwright/test";
import type { SettlementEvent, SettlementOptions } from "../services/types";

async function settle(request: APIRequestContext, options: SettlementOptions) {
  const start = await request.post("/api/settlement", { data: options });
  expect(start.status()).toBe(201);
  const { token } = await start.json();
  const stream = await request.get(
    "/api/events?token=" + encodeURIComponent(token),
  );
  expect(stream.status()).toBe(200);
  return (await stream.text())
    .split("\n\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as SettlementEvent);
}

test("the enrolled Stone debit uses the local verifier and simulated fiat rail", async ({
  request,
}) => {
  const events = await settle(request, {
    scenario: "cross-border-fx",
    rail: "fiat",
    useRealProver: true,
  });
  if (!process.env.STONE_VERIFIER || !process.env.STONE_VERIFIER_SHA256) {
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(events.some((e) => e.type === "complete")).toBe(false);
    return;
  }
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "proof:report",
      report: expect.objectContaining({
        verificationResult: "VALID",
        proverType: "stone",
        txCount: 1,
      }),
    }),
  );
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "complete",
      result: expect.objectContaining({
        rails: { fiat: { messageId: "MOCK-0", date: expect.any(String) } },
      }),
    }),
  );
});
test("an unenrolled Bitcoin transition gets an error and zero completed settlements", async ({
  request,
}) => {
  const events = await settle(request, {
    scenario: "aid-voucher",
    rail: "bitcoin",
    useRealProver: true,
  });
  expect(events.map((e) => e.type)).toEqual(["error"]);
});
test("explicit simulation labels the receipt", async ({ request }) => {
  const events = await settle(request, {
    scenario: "food-recall",
    rail: "solana",
    useRealProver: false,
  });
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "proof:report",
      report: expect.objectContaining({
        verificationResult: "SIMULATED",
        proverType: "mock",
      }),
    }),
  );
});
