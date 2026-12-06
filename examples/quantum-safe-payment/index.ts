const args = process.argv.slice(2);
const configured = process.env.PAYMENT_PROFILE;
if (
  configured !== undefined &&
  configured !== "commercial" &&
  configured !== "cnsa-2.0"
)
  throw new Error("Unknown configured payment profile");
if (
  configured !== undefined &&
  args.some(
    (arg) => arg.startsWith("--profile=") && arg !== "--profile=" + configured,
  )
)
  throw new Error("Payment profile conflicts with configured policy");
if (args.includes("--staging")) {
  if (
    args[0] !== "--profile=cnsa-2.0" ||
    args[1] !== "--staging" ||
    args.length < 4 ||
    args.slice(2).some((arg) => arg.startsWith("--"))
  )
    throw new Error("Pass --profile=cnsa-2.0 --staging ROLE CONFIG [INPUT]");
  if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT)
    throw new Error(
      "OpenTelemetry export is unavailable in the strict payment profile",
    );
  process.env.PAYMENT_PROFILE = "cnsa-2.0";
  const { runStagingPayment } = await import("./staging.js");
  await runStagingPayment(args.slice(2));
} else {
  // Keep the operator staging route isolated from the ephemeral demo ceremony.
  const demo = "./local-demo.ts";
  await import(demo);
}
export {};
