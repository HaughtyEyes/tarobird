/** Shared by storage and transport without creating a store/index import cycle. */
export class HubError extends Error {
  /** `detail` names the item at fault for an authorized caller; never put secrets in it. */
  constructor(readonly code: string, readonly status = 400, readonly detail?: Record<string, unknown>) { super(code); }
}
