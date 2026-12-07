import { createSecureContext, type SecureContextOptions } from "node:tls";

const checkedPolicies = new WeakSet<SecureContextOptions>();

/** Check the configured TLS algorithms before loading credentials or opening sockets. */
export function requirePaymentTlsRuntime(
  profile: string,
  policy: SecureContextOptions,
): void {
  if (checkedPolicies.has(policy)) return;
  try {
    createSecureContext(policy);
  } catch (cause) {
    throw new Error(
      `${profile} payment TLS is unavailable with Node ${process.version} and OpenSSL ${process.versions.openssl}. The runtime must support TLS 1.3 and ${policy.ecdhCurve}.`,
      { cause },
    );
  }
  checkedPolicies.add(policy);
}
