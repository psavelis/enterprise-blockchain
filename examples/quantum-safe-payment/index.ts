const args = process.argv.slice(2);
if (args.includes("--staging")) {
  if (
    args[0] !== "--profile=cnsa-2.0" ||
    args[1] !== "--staging" ||
    args.length < 4
  )
    throw new Error("Pass --profile=cnsa-2.0 --staging ROLE CONFIG [INPUT]");
  const { runStagingPayment } = await import("./staging");
  await runStagingPayment(args.slice(2));
} else {
  // Keep the operator staging route isolated from the ephemeral demo ceremony.
  const demo = "./local-demo.ts";
  await import(demo);
}
export {};
