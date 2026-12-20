import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";

export const defaultAsrUrl = "http://127.0.0.1:8412/transcribe";
export class NoLocalSpeechError extends Error {
  constructor() { super("No speech recognized"); }
}
export type SharedLocalAsr =
  | { model: "qingyu-qwen"; port: 18412 }
  | { model: "qingyu-sensevoice"; port: 8412 | 18413 };

/** The built-in installer writes an explicit URL and repair command. Leave
 * those, manual installations, and even an explicit opt-out untouched. */
export function canShareLocalAsr(env: NodeJS.ProcessEnv): boolean {
  return [env.ASR_HTTP_URL, env.ASR_CLI_PYTHON, env.ASR_CLI_SCRIPT, env.ASR_SERVICE_COMMAND, env.ASR_MODEL_PATH]
    .every(value => value === undefined);
}

// No proxy, redirect, dynamic host, or address supplied by a health response.
// /health accepts no file name. /transcribe receives only a temporary WAV.
function loopback(port: SharedLocalAsr["port"], signal: AbortSignal, wav?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = wav === undefined ? undefined : JSON.stringify({ path: wav });
    const req = http.request({
      agent: false, host: "127.0.0.1", port, signal,
      method: body ? "POST" : "GET", path: body ? "/transcribe" : "/health",
      headers: body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {},
    }, response => {
      response.on("error", reject);
      if (response.statusCode !== 200) {
        response.destroy();
        // Both bundled QingYu workers reserve 422 for empty recognition.
        reject(wav && response.statusCode === 422 ? new NoLocalSpeechError()
          : new Error(`Local speech service returned HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > (body ? 1024 * 1024 : 8192)) {
          response.destroy(new Error("Local speech response too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
    });
    req.on("error", reject);
    req.end(body);
  });
}

interface Health { service?: string; model?: string; state?: string; ok?: boolean }
type Probe = (port: SharedLocalAsr["port"], signal: AbortSignal) => Promise<string>;

function senseVoiceReady(info: Health | null): boolean {
  // The standalone QingYu worker reports only these two fields.
  return info?.ok === true && info.model === "SenseVoiceSmall-int8"
    && (info.state === undefined || info.state === "ready");
}

/** Only a refused connection means the default endpoint is absent. A busy,
 * restarting, custom or slow server still owns its recordings. */
export async function findSharedLocalAsr(options: {
  signal?: AbortSignal; probe?: Probe; waitMs?: number; retryMs?: number;
} = {}): Promise<SharedLocalAsr | undefined> {
  const { signal, probe = loopback } = options;
  const until = Date.now() + (options.waitMs ?? 0);
  async function health(port: SharedLocalAsr["port"]): Promise<Health | null | "absent"> {
    signal?.throwIfAborted();
    // Windows can take over two seconds to report a closed loopback port.
    const timeout = AbortSignal.timeout(process.platform === "win32" ? 3500 : 750);
    try {
      const raw = await probe(port, signal ? AbortSignal.any([signal, timeout]) : timeout);
      signal?.throwIfAborted();
      if (!raw.startsWith("{")) return null;
      return JSON.parse(raw);
    } catch (error) {
      signal?.throwIfAborted();
      return (error as NodeJS.ErrnoException)?.code === "ECONNREFUSED" ? "absent" : null;
    }
  }
  while (true) {
    const primary = await health(8412);
    if (primary !== "absent") return senseVoiceReady(primary) ? { model: "qingyu-sensevoice", port: 8412 } : undefined;
    const [qwen, sense] = await Promise.all([health(18412), health(18413)]);
    const resident = qwen && qwen !== "absent" && qwen.service === "qingyu-local-v1" && qwen.model === "Qwen3-ASR-0.6B" ? qwen : undefined;
    if (resident?.ok === true && resident.state === "ready") return { model: "qingyu-qwen", port: 18412 };
    if (sense !== "absent" && senseVoiceReady(sense)) return { model: "qingyu-sensevoice", port: 18413 };
    // Allow the resident worker to finish handing over to/from the default
    // service. Status reads never sleep or trigger loading.
    if (!resident || resident.ok !== false || (resident.state !== "standby" && resident.state !== "loading")) return;
    const remaining = until - Date.now();
    if (remaining <= 0) return;
    await wait(Math.min(remaining, options.retryMs ?? 1000), undefined, { signal });
  }
}

export async function transcribeSharedWav(route: SharedLocalAsr, wav: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const text = await loopback(route.port, signal ? AbortSignal.any([signal, timeout]) : timeout, wav);
  signal?.throwIfAborted();
  if (!text) throw new Error("Local speech service returned an empty transcript");
  return text;
}
