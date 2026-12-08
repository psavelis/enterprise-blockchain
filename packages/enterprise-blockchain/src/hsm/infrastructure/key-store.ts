import { requireCommercialPaymentProcess } from "../../shared/payment-process-profile.js";
import type { KeyEntry } from "../domain/entities.js";
import type { KeyStore } from "../domain/ports.js";

export class InMemoryKeyStore implements KeyStore {
  private readonly data = new Map<string, KeyEntry>();

  has(label: string): boolean {
    return this.data.has(label);
  }

  get(label: string): KeyEntry | undefined {
    requireCommercialPaymentProcess("Software HSM key storage");
    return this.data.get(label);
  }

  set(label: string, entry: KeyEntry): void {
    this.data.set(label, entry);
  }
}
