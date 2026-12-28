import type { CourtType } from "../state/docs.js";
import type { PortalClient } from "./client.js";
import { createDistrictAdapter } from "./district.js";
import { createHighAdapter } from "./high.js";
import { createSupremeAdapter } from "./supreme.js";
import type { PortalAdapter } from "./types.js";

export type PortalAdapters = Partial<Record<CourtType, PortalAdapter>>;

export function createPortalAdapters(client: PortalClient): Record<CourtType, PortalAdapter> {
  return {
    supreme: createSupremeAdapter(client),
    high: createHighAdapter(client),
    district: createDistrictAdapter(client),
  };
}
