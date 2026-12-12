import { z } from "zod";
import { hostEngineSchema } from "./engine-settings.js";

// Only normalized versions and built-in identities cross the wire. No paths,
// command output, download URLs or instructions supplied by the registry.
export const cliVersionSchema = z.string().max(64).regex(/^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
export const cliUpdatesSchema = z.object({
  checkedAt: z.number().int().nonnegative(),
  updates: z.array(z.object({
    engine: hostEngineSchema, installed: cliVersionSchema, latest: cliVersionSchema,
  }).strict()).max(hostEngineSchema.options.length),
  unavailable: z.array(hostEngineSchema).max(hostEngineSchema.options.length),
}).strict();
export type CliUpdates = z.infer<typeof cliUpdatesSchema>;
