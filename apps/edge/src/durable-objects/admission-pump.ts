import type { SaleConfig } from "@gather/contracts";
import type { AdmissionDeliveryResult } from "./admission-delivery.js";
import type { AdmissionReadiness } from "./waiting-room.js";

export interface SaleAuthoritySnapshot {
  sale: SaleConfig;
  inventoryAvailable: boolean;
  backendHealthy: boolean;
  transitionDraining: boolean;
  inventoryVersion?: number | null;
  availableSeats?: number | null;
  soldOutCutoff?: { sequenceNumber: number; version: number } | null;
}

export type AdmissionPumpResult = {
  kind: "empty" | "paused" | "at_capacity" | "bounded" | "retry" | "sold_out";
  delivered: number;
};

interface PumpOptions {
  fetchAuthority: () => Promise<SaleAuthoritySnapshot | null>;
  deliver: (input: { sale: SaleConfig; readiness: AdmissionReadiness }) => Promise<AdmissionDeliveryResult>;
  maxSteps?: number;
}

const defaultMaxSteps = 20;
const hardMaxSteps = 100;

/**
 * Bounded, ordered admission loop shared by the Durable Object alarm handler
 * and the sale-transition coordinator. Authority is re-fetched for every step
 * so a sale change stops delivery instead of acting on a stale snapshot, and
 * the loop stops at the first uncertain outcome so a later entry can never
 * overtake an unresolved earlier one.
 */
export async function pumpAdmissions(options: PumpOptions): Promise<AdmissionPumpResult> {
  const maxSteps = options.maxSteps ?? defaultMaxSteps;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > hardMaxSteps) {
    return { kind: "retry", delivered: 0 };
  }
  let delivered = 0;
  for (let step = 0; step < maxSteps; step++) {
    const authority = await options.fetchAuthority().catch(() => null);
    if (!authority) return { kind: "retry", delivered };
    const readiness: AdmissionReadiness = {
      backendHealthy: authority.backendHealthy,
      inventoryAvailable: authority.inventoryAvailable,
      transitionDraining: authority.transitionDraining,
      maxOutstanding: authority.sale.admissionBatchSize,
      soldOutCutoff: authority.soldOutCutoff ?? null,
      ...(authority.inventoryVersion != null ? { inventoryVersion: authority.inventoryVersion } : {}),
      ...(authority.availableSeats != null ? { availableSeats: authority.availableSeats } : {}),
    };
    const result = await options.deliver({ sale: authority.sale, readiness });
    switch (result.kind) {
      case "delivered":
        delivered++;
        break;
      case "empty":
        return { kind: "empty", delivered };
      case "at_capacity":
        return { kind: "at_capacity", delivered };
      case "sold_out":
        return { kind: "sold_out", delivered };
      case "paused":
      case "sale_mismatch":
        return { kind: "paused", delivered };
      default:
        return { kind: "retry", delivered };
    }
  }
  return { kind: "bounded", delivered };
}
