import {
  ledgerPaymentProfile,
  requireLedgerTransport,
} from "../shared/payment-transport.js";
import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";

import grpc from "@grpc/grpc-js";
import {
  connect,
  hash,
  signers,
  type ConnectOptions,
  type Contract,
  type Gateway,
  type Identity,
  type Signer,
} from "@hyperledger/fabric-gateway";

import { getOptionalEnv, getRequiredEnv } from "../shared/env.js";
import {
  CircuitBreaker,
  FABRIC_RETRY_POLICY,
  withRetry,
  type CircuitBreakerOptions,
} from "../shared/retry.js";
import {
  createTracer,
  withSpan,
  TelemetryAttributes,
} from "../../shared/telemetry.js";
import type {
  FabricGatewayProfile,
  FabricProposalPlan,
  IFabricConnectionFactory,
  IFabricGatewayFactory,
  IFabricProfileFactory,
  IFabricProposalBuilder,
} from "./ports.js";

const tracer = createTracer("fabric-gateway");

export type { FabricGatewayProfile, FabricProposalPlan } from "./ports.js";

export class FabricProfileFactory implements IFabricProfileFactory {
  createProfileFromEnv(
    env: NodeJS.ProcessEnv = process.env,
  ): FabricGatewayProfile {
    const profile: FabricGatewayProfile = {
      ...ledgerPaymentProfile(env.PAYMENT_PROFILE),
      mspId: getRequiredEnv("FABRIC_MSP_ID", env),
      channelName: getRequiredEnv("FABRIC_CHANNEL_NAME", env),
      chaincodeName: getRequiredEnv("FABRIC_CHAINCODE_NAME", env),
      peerEndpoint: getRequiredEnv("FABRIC_PEER_ENDPOINT", env),
      tlsCertPath: getRequiredEnv("FABRIC_TLS_CERT_PATH", env),
      identityCertPath: getRequiredEnv("FABRIC_IDENTITY_CERT_PATH", env),
      privateKeyPath: getRequiredEnv("FABRIC_PRIVATE_KEY_PATH", env),
    };

    const peerHostAlias = getOptionalEnv("FABRIC_PEER_HOST_ALIAS", env);
    if (peerHostAlias) {
      profile.peerHostAlias = peerHostAlias;
    }

    return profile;
  }

  createProfile(profile: FabricGatewayProfile): FabricGatewayProfile {
    if (!profile.peerEndpoint.includes(":")) {
      throw new Error(
        "FabricGatewayProfile.peerEndpoint must be in host:port format",
      );
    }
    return profile;
  }
}

function requireFabricTransport(profile: FabricGatewayProfile): void {
  requireLedgerTransport(
    profile.paymentProfile,
    "Fabric",
    "@grpc/grpc-js createSsl and the Fabric peer/orderer TLS stacks",
  );
}

export class FabricConnectionFactory implements IFabricConnectionFactory {
  async createGrpcClient(profile: FabricGatewayProfile): Promise<grpc.Client> {
    return withSpan(tracer, "fabric.createGrpcClient", async (span) => {
      span.setAttribute(TelemetryAttributes.BLOCKCHAIN_PLATFORM, "fabric");
      span.setAttribute("fabric.peer_endpoint", profile.peerEndpoint);

      requireFabricTransport(profile);
      const tlsRootCert = await readFile(profile.tlsCertPath);
      const credentials = grpc.credentials.createSsl(tlsRootCert);
      const options: grpc.ClientOptions = {};

      if (profile.peerHostAlias) {
        options["grpc.ssl_target_name_override"] = profile.peerHostAlias;
        options["grpc.default_authority"] = profile.peerHostAlias;
        span.setAttribute("fabric.peer_host_alias", profile.peerHostAlias);
      }

      return new grpc.Client(profile.peerEndpoint, credentials, options);
    });
  }

  async createIdentity(profile: FabricGatewayProfile): Promise<Identity> {
    requireFabricTransport(profile);
    return withSpan(tracer, "fabric.createIdentity", async (span) => {
      span.setAttribute("fabric.msp_id", profile.mspId);
      return {
        mspId: profile.mspId,
        credentials: await readFile(profile.identityCertPath),
      };
    });
  }

  async createSigner(profile: FabricGatewayProfile): Promise<Signer> {
    requireFabricTransport(profile);
    return withSpan(tracer, "fabric.createSigner", async () => {
      const privateKeyPem = await readFile(profile.privateKeyPath);
      const privateKey = createPrivateKey(privateKeyPem);
      return signers.newPrivateKeySigner(privateKey);
    });
  }
}

export class FabricGatewayFactory implements IFabricGatewayFactory {
  constructor(private readonly connectionFactory: IFabricConnectionFactory) {}

  async createGateway(
    profile: FabricGatewayProfile,
  ): Promise<{ gateway: Gateway; client: grpc.Client }> {
    return withSpan(tracer, "fabric.createGateway", async (span) => {
      span.setAttribute(TelemetryAttributes.BLOCKCHAIN_PLATFORM, "fabric");
      span.setAttribute(
        TelemetryAttributes.BLOCKCHAIN_CHANNEL,
        profile.channelName,
      );
      span.setAttribute(
        TelemetryAttributes.BLOCKCHAIN_CHAINCODE,
        profile.chaincodeName,
      );

      requireFabricTransport(profile);
      const client = await this.connectionFactory.createGrpcClient(profile);
      const identity = await this.connectionFactory.createIdentity(profile);
      const signer = await this.connectionFactory.createSigner(profile);

      const options: ConnectOptions = {
        client,
        identity,
        signer,
        hash: hash.sha256,
      };

      return {
        gateway: connect(options),
        client,
      };
    });
  }

  getContract(gateway: Gateway, profile: FabricGatewayProfile): Contract {
    requireFabricTransport(profile);
    const network = gateway.getNetwork(profile.channelName);
    return network.getContract(profile.chaincodeName);
  }
}

export class FabricProposalBuilder implements IFabricProposalBuilder {
  buildRecordShipmentProposal(input: {
    lotId: string;
    shipmentId: string;
    temperatureCelsius: number;
    location: string;
    telemetryTimestamp: string;
    endorsingOrganizations: string[];
  }): FabricProposalPlan {
    const payload = JSON.stringify(input);

    return {
      transactionName: "RecordShipment",
      args: [
        input.lotId,
        input.shipmentId,
        String(input.temperatureCelsius),
        input.location,
      ],
      transientData: {
        telemetryTimestamp: Buffer.from(input.telemetryTimestamp, "utf8"),
      },
      endorsingOrganizations: input.endorsingOrganizations,
      payloadDigestHex: Buffer.from(
        hash.sha256(Buffer.from(payload, "utf8")),
      ).toString("hex"),
    };
  }

  buildEvaluateRecallRequest(input: {
    lotId: string;
    reason: string;
  }): FabricProposalPlan {
    const args = [input.lotId];
    const transientData = {
      recallReason: Buffer.from(input.reason, "utf8"),
    };
    return {
      transactionName: "TraceOrigin",
      args,
      transientData,
      endorsingOrganizations: ["RetailerMSP", "SupplierMSP"],
      payloadDigestHex: Buffer.from(
        hash.sha256(Buffer.from(JSON.stringify(input), "utf8")),
      ).toString("hex"),
    };
  }
}

/**
 * Resilient Fabric gateway client with circuit breaker and retry support.
 *
 * Circuit breaker prevents cascading failures when Fabric peer is unavailable.
 * Retry policy handles transient gRPC errors (UNAVAILABLE, DEADLINE_EXCEEDED).
 */
export class FabricGatewayClientSketch
  implements
    IFabricProfileFactory,
    IFabricConnectionFactory,
    IFabricGatewayFactory,
    IFabricProposalBuilder
{
  private readonly profileFactory = new FabricProfileFactory();
  private readonly connectionFactory = new FabricConnectionFactory();
  private readonly gatewayFactory = new FabricGatewayFactory(
    this.connectionFactory,
  );
  private readonly proposalBuilder = new FabricProposalBuilder();
  private readonly circuitBreaker: CircuitBreaker;

  constructor(circuitBreakerOptions?: Partial<CircuitBreakerOptions>) {
    this.circuitBreaker = new CircuitBreaker(
      circuitBreakerOptions,
      "fabric-gateway",
    );
  }

  createProfileFromEnv(env?: NodeJS.ProcessEnv): FabricGatewayProfile {
    return this.profileFactory.createProfileFromEnv(env);
  }

  createProfile(profile: FabricGatewayProfile): FabricGatewayProfile {
    return this.profileFactory.createProfile(profile);
  }

  createGrpcClient(profile: FabricGatewayProfile): Promise<grpc.Client> {
    return this.connectionFactory.createGrpcClient(profile);
  }

  createIdentity(profile: FabricGatewayProfile): Promise<Identity> {
    return this.connectionFactory.createIdentity(profile);
  }

  createSigner(profile: FabricGatewayProfile): Promise<Signer> {
    return this.connectionFactory.createSigner(profile);
  }

  createGateway(
    profile: FabricGatewayProfile,
  ): Promise<{ gateway: Gateway; client: grpc.Client }> {
    return this.circuitBreaker.execute(() =>
      withRetry(
        () => this.gatewayFactory.createGateway(profile),
        FABRIC_RETRY_POLICY,
        [],
        extractGrpcErrorCode,
        "fabric.createGateway",
      ),
    );
  }

  getContract(gateway: Gateway, profile: FabricGatewayProfile): Contract {
    return this.gatewayFactory.getContract(gateway, profile);
  }

  buildRecordShipmentProposal(input: {
    lotId: string;
    shipmentId: string;
    temperatureCelsius: number;
    location: string;
    telemetryTimestamp: string;
    endorsingOrganizations: string[];
  }): FabricProposalPlan {
    return this.proposalBuilder.buildRecordShipmentProposal(input);
  }

  buildEvaluateRecallRequest(input: {
    lotId: string;
    reason: string;
  }): FabricProposalPlan {
    return this.proposalBuilder.buildEvaluateRecallRequest(input);
  }

  /** Get circuit breaker state for monitoring dashboards. */
  getCircuitBreakerHealth() {
    return this.circuitBreaker.getHealthStatus();
  }

  /** Reset circuit breaker (use after resolving underlying issues). */
  resetCircuitBreaker(): void {
    this.circuitBreaker.reset();
  }
}

/**
 * Extract gRPC error codes for retry policy decisions.
 * Maps gRPC status codes to string names.
 */
function extractGrpcErrorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    // gRPC-js ServiceError has numeric code
    if (typeof e.code === "number") {
      // Map gRPC status codes: https://grpc.io/docs/guides/status-codes/
      const grpcCodeMap: Record<number, string> = {
        0: "OK",
        1: "CANCELLED",
        2: "UNKNOWN",
        3: "INVALID_ARGUMENT",
        4: "DEADLINE_EXCEEDED",
        5: "NOT_FOUND",
        6: "ALREADY_EXISTS",
        7: "PERMISSION_DENIED",
        8: "RESOURCE_EXHAUSTED",
        9: "FAILED_PRECONDITION",
        10: "ABORTED",
        11: "OUT_OF_RANGE",
        12: "UNIMPLEMENTED",
        13: "INTERNAL",
        14: "UNAVAILABLE",
        15: "DATA_LOSS",
        16: "UNAUTHENTICATED",
      };
      return grpcCodeMap[e.code] ?? "UNKNOWN";
    }
    if (typeof e.code === "string") return e.code.toUpperCase();
  }
  return "UNKNOWN";
}

export type {
  IFabricProfileFactory,
  IFabricConnectionFactory,
  IFabricGatewayFactory,
  IFabricProposalBuilder,
} from "./ports.js";
