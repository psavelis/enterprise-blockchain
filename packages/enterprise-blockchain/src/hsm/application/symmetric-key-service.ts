import { requireCommercialPaymentProcess } from "../../shared/payment-process-profile.js";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import type { SymmetricKeyEntry, WrappedKey } from "../domain/entities.js";
import type { AuditLog, KeyStore } from "../domain/ports.js";

/**
 * AES-256-GCM symmetric operations — key generation, wrapping, unwrapping.
 *
 * The raw key is stored as Uint8Array in the domain entity to enable
 * explicit zeroization. In a production HSM the key never leaves
 * hardware-protected storage. Do not persist or log the key bytes.
 *
 * SECURITY: Intermediate key buffers are zeroized after use to minimize
 * key material exposure in memory.
 */
export class SymmetricKeyService {
  constructor(
    private readonly keyStore: KeyStore,
    private readonly audit: AuditLog,
  ) {}

  generateSymmetricKey(keyLabel: string): void {
    requireCommercialPaymentProcess("Legacy HSM key wrapping");
    if (this.keyStore.has(keyLabel)) {
      throw new Error(`HSM key already exists: ${keyLabel}`);
    }
    this.keyStore.set(keyLabel, {
      kind: "symmetric",
      keyLabel,
      // Buffer is a Uint8Array subclass; no copy needed
      keyBytes: randomBytes(32),
      createdAt: new Date().toISOString(),
    });
    this.audit.record("generateSymmetricKey", keyLabel, "success");
  }

  /**
   * Wrap a DEK (data encryption key) using the KEK (key encryption key).
   *
   * SECURITY: The kekBuffer is zeroized after use.
   */
  wrapKey(plaintextDek: Buffer, kekLabel: string): WrappedKey {
    const kek = this.requireSymmetric(kekLabel);
    const kekBuffer = Buffer.from(kek.keyBytes);
    const iv = randomBytes(12);

    try {
      const cipher = createCipheriv("aes-256-gcm", kekBuffer, iv);
      const wrappedDek = Buffer.concat([
        cipher.update(plaintextDek),
        cipher.final(),
      ]);
      const authTag = cipher.getAuthTag();

      this.audit.record("wrapKey", kekLabel, "success");

      return {
        algorithm: "aes-256-gcm",
        wrappedDek: wrappedDek.toString("hex"),
        iv: iv.toString("hex"),
        authTag: authTag.toString("hex"),
        kekLabel,
        wrappedAt: new Date().toISOString(),
      };
    } finally {
      // Zeroize intermediate key material
      kekBuffer.fill(0);
    }
  }

  /**
   * Unwrap a DEK using the KEK.
   *
   * SECURITY: The kekBuffer is zeroized after use.
   * CALLER RESPONSIBILITY: The returned DEK buffer MUST be zeroized
   * after use via `dekBuffer.fill(0)`.
   */
  unwrapKey(wrapped: WrappedKey): Buffer {
    const kek = this.requireSymmetric(wrapped.kekLabel);
    const kekBuffer = Buffer.from(kek.keyBytes);
    const iv = Buffer.from(wrapped.iv, "hex");
    const authTag = Buffer.from(wrapped.authTag, "hex");
    const wrappedBuf = Buffer.from(wrapped.wrappedDek, "hex");

    try {
      const decipher = createDecipheriv("aes-256-gcm", kekBuffer, iv);
      decipher.setAuthTag(authTag);
      const plaintext = Buffer.concat([
        decipher.update(wrappedBuf),
        decipher.final(),
      ]);
      this.audit.record("unwrapKey", wrapped.kekLabel, "success");
      return plaintext;
    } catch {
      this.audit.record(
        "unwrapKey",
        wrapped.kekLabel,
        "failed",
        "GCM authentication failed",
      );
      throw new Error("HSM unwrapKey: GCM authentication failed");
    } finally {
      // Zeroize intermediate key material
      kekBuffer.fill(0);
    }
  }

  requireSymmetric(kekLabel: string): SymmetricKeyEntry {
    requireCommercialPaymentProcess("Legacy HSM key wrapping");
    const entry = this.keyStore.get(kekLabel);
    if (!entry) {
      this.audit.record("keyLookup", kekLabel, "failed", "key not found");
      throw new Error(`HSM key not found: ${kekLabel}`);
    }
    if (entry.kind !== "symmetric") {
      this.audit.record("keyLookup", kekLabel, "failed", "unexpected key type");
      throw new Error(`HSM key '${kekLabel}' is not a symmetric key`);
    }
    return entry;
  }
}
