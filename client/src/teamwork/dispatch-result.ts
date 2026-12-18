import { HubHttpError } from "../http-error.js";

// Only explicit negative receipts let a replacement input use a new ID.
export class WithdrawnInput extends Error {
  constructor(cause: unknown) { super(cause instanceof Error ? cause.message : "teamwork_target_offline", { cause }); }
}

// These Hub responses are emitted before the route can accept an input.
// A generic 503, timeout or dropped reply does not prove non-delivery.
export function refusedBeforeRouting(error: unknown): boolean {
  return error instanceof WithdrawnInput || error instanceof HubHttpError && (
    (error.status === 409 && error.code === "teamwork_input_withdrawn") ||
    (error.status === 503 && error.code === "hub_stopping") ||
    (error.status === 429 && error.code === "rate_limited")
  );
}
