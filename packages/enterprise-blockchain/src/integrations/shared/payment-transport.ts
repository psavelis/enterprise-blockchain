import { requireCommercialPaymentProcess } from "../../shared/payment-process-profile.js";
import type { X509Certificate } from "node:crypto";
import {
  createServer,
  type TLSSocket,
  type SecureContextOptions,
} from "node:tls";
import { requirePaymentTlsRuntime } from "./payment-tls-runtime.js";

/** RFC 10024 hybrid group for this commercial payment example. */
export const PAYMENT_TLS_GROUP = "X25519MLKEM768";
const commercialTls = {
  minVersion: "TLSv1.3",
  maxVersion: "TLSv1.3",
  ecdhCurve: PAYMENT_TLS_GROUP,
} satisfies SecureContextOptions;

export interface PaymentTransportIdentity {
  /** PEM server certificate chain, private key and trusted client CA. */
  cert: Buffer;
  key: Buffer;
  ca: Buffer;
  /** Exact client DNS subjectAltName enrolled for the bank on this link. */
  peerDnsName: string;
}

/** Only authenticated, enrolled peers reach the application callback. */
export function createPaymentTransportServer(
  identity: PaymentTransportIdentity,
  accept: (peer: TLSSocket, certificate: X509Certificate) => void,
) {
  requireCommercialPaymentProcess("Commercial TLS payment listener");
  if (!identity.peerDnsName || identity.peerDnsName.includes("*")) {
    throw new Error("An exact enrolled peer DNS name is required");
  }
  requirePaymentTlsRuntime("Commercial", commercialTls);
  return createServer(
    {
      cert: identity.cert,
      key: identity.key,
      ca: identity.ca,
      requestCert: true,
      rejectUnauthorized: true,
      ...commercialTls,
    },
    (peer) => {
      try {
        requireCommercialPaymentProcess("Commercial TLS payment listener");
      } catch {
        peer.destroy();
        return;
      }
      const cert = peer.getPeerX509Certificate();
      if (
        !peer.authorized ||
        !cert ||
        cert.checkHost(identity.peerDnsName, {
          subject: "never",
          wildcards: false,
        }) !== identity.peerDnsName
      ) {
        peer.end("DENIED peer identity\n");
        return;
      }
      accept(peer, cert);
    },
  );
}

export function ledgerPaymentProfile(value: string | undefined): {
  paymentProfile?: "commercial" | "cnsa-2.0";
} {
  if (value === undefined) return {};
  if (value === "commercial" || value === "cnsa-2.0")
    return { paymentProfile: value };
  throw new Error("Unknown ledger payment profile");
}

export function requireLedgerTransport(
  value: string | undefined,
  ledger: string,
  dependency: string,
): void {
  const selected = ledgerPaymentProfile(value).paymentProfile;
  const configured = ledgerPaymentProfile(
    process.env.PAYMENT_PROFILE,
  ).paymentProfile;
  if (selected === "cnsa-2.0" || configured === "cnsa-2.0")
    throw new Error(
      ledger +
        " strict payment connection refused: " +
        dependency +
        " must enforce MLKEM1024 mTLS and current certificate status on each hop",
    );
}

export {
  MAX_PAYMENT_BYTES,
  sendStrictPayment,
  startStrictPaymentIngress,
  startStrictPaymentReceiver,
  type StrictPaymentHop,
} from "./strict-payment-transport.js";
