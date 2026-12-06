/** Resolve the deployment profile before using an auxiliary payment capability. */
export function isStrictPaymentProcess(): boolean {
  switch (process.env.PAYMENT_PROFILE) {
    case undefined:
    case "commercial":
      return false;
    case "cnsa-2.0":
      return true;
    default:
      throw new Error("Unknown configured payment profile");
  }
}

export function requireCommercialPaymentProcess(capability: string): void {
  if (isStrictPaymentProcess())
    throw new Error(
      `${capability} is unavailable in the strict payment profile`,
    );
}
