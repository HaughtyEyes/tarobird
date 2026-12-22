import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";

export const defaultAsrUrl = "http://127.0.0.1:8412/transcribe";
export class NoLocalSpeechError extends Error {
  constructor() { super("No speech recognized"); }
}
export class QingYuUnavailableError extends Error {
  constructor() { super("Selected local QingYu engine unavailable"); }
}
export type SharedLocalAsr =
  | { model: "qingyu-xasr"; port: 8412 | 18414 }
  | { model: "qingyu-qwen"; port: 18412 }
  | { model: "qingyu-sensevoice"; port: 8412 | 18413 };

/** Even empty values can be an explicit opt-out. */
export function canShareLocalAsr(env: NodeJS.ProcessEnv): boolean {
  return [env.ASR_HTTP_URL, env.ASR_CLI_PYTHON, env.ASR_CLI_SCRIPT, env.ASR_SERVICE_COMMAND, env.ASR_MODEL_PATH]
    .every(value => value === undefined);
}

// Read only bounded, local settings files. Never use a URL from another app
// as the destination, execute a command from it, or log its contents.
async function readSettings(file: string): Promise<Record<string, unknown> | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.size > 262144) return;
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== info.size) return;
    const value = JSON.parse(data.subarray(0, bytesRead).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* absent, in transition or not readable */ }
  finally { await handle?.close().catch(() => {}); }
}

/** Call only with values from the shared integrations file, after ruling out
 * process and per-Bot overrides. A URL alone never proves installer ownership. */
export async function isDefaultAsrInstall(home: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.ASR_HTTP_URL !== defaultAsrUrl) return false;
  const root = path.join(home, ".tarobot", "integrations", "qwen3-asr");
  const python = path.join(root, ".venv", "bin", "python");
  // Match the installer's shlex.join, without parsing or executing shell text.
  const quote = (word: string) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(word) ? word : "'" + word.replaceAll("'", `'"'"'`) + "'";
  if (env.ASR_CLI_PYTHON !== python || env.ASR_CLI_SCRIPT !== path.join(root, "transcribe.py")
    || env.ASR_SERVICE_COMMAND !== [python, path.join(root, "service-control.py"), "--dir", root, "--restart"].map(quote).join(" ")) return false;
  const record = await readSettings(path.join(root, "installation.json"));
  return record?.format === 1 && record.port === 8412 && record.ready === true && record.service === true
    && !!record.installationId && !!env.ASR_MODEL_PATH && record.modelPath === env.ASR_MODEL_PATH;
}

export async function qingYuPort(env: NodeJS.ProcessEnv, home = env.HOME ?? env.USERPROFILE,
  platform: NodeJS.Platform = process.platform): Promise<SharedLocalAsr["port"] | undefined> {
  const base = env.QINGYU_DATA_DIR || (platform === "darwin" && home ? path.join(home, "Library", "Application Support", "QingYuIME")
    : platform === "win32" && env.APPDATA ? path.join(env.APPDATA, "QingYuIME") : undefined);
  if (!base || !path.isAbsolute(base) || /^[\\/]{2}/.test(base)) return;
  const data = await readSettings(path.join(base, "settings.json"));
  if (data?.asrMode !== "localQwenHTTP" || typeof data.localQwenURL !== "string") return;
  const url = data.localQwenURL.trim().replace(/\/$/, "");
  for (const port of [8412, 18412, 18413, 18414] as const) {
    if (url === "http://127.0.0.1:" + port) return port;
  }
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
        // The bundled QingYu workers reserve 422 for empty recognition.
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

function isQwen(info: Health) {
  return info.service === "qingyu-local-v1" && info.model === "Qwen3-ASR-0.6B";
}

function xasrReady(info: Health) {
  return info.ok === true && info.service === "qingyu-xasr-v1" && info.model === "X-ASR-zh-en-480ms-int8"
    && (info.state === undefined || info.state === "ready");
}

function senseVoiceReady(info: Health | null): boolean {
  // The standalone QingYu worker reports only these two fields.
  return info?.ok === true && info.model === "SenseVoiceSmall-int8"
    && (info.state === undefined || info.state === "ready");
}

/** Only a refused connection means the default endpoint is absent. A busy,
 * restarting, custom or slow server still owns its recordings. */
export async function findSharedLocalAsr(options: {
  selected?: SharedLocalAsr["port"]; signal?: AbortSignal; probe?: Probe; waitMs?: number; retryMs?: number;
} = {}): Promise<SharedLocalAsr | undefined> {
  const { signal, probe = loopback } = options;
  const until = Date.now() + (options.waitMs ?? 0);
  async function health(port: SharedLocalAsr["port"]): Promise<Health | null | "absent" | "standard"> {
    signal?.throwIfAborted();
    // Windows can take over two seconds to report a closed loopback port.
    const timeout = AbortSignal.timeout(process.platform === "win32" ? 3500 : 750);
    try {
      const raw = await probe(port, signal ? AbortSignal.any([signal, timeout]) : timeout);
      signal?.throwIfAborted();
      if (port === 8412 && raw === "ok") return "standard";
      if (!raw.startsWith("{")) return null;
      return JSON.parse(raw);
    } catch (error) {
      signal?.throwIfAborted();
      return (error as NodeJS.ErrnoException)?.code === "ECONNREFUSED" ? "absent" : null;
    }
  }
  const selected = options.selected;
  while (true) {
    if (selected && selected !== 8412) {
      const info = await health(selected);
      if (info && typeof info === "object") {
        if (selected === 18414 && xasrReady(info)) return { model: "qingyu-xasr", port: selected };
        if (selected === 18413 && senseVoiceReady(info)) return { model: "qingyu-sensevoice", port: selected };
        if (selected === 18412 && isQwen(info)) {
          if (info.ok === true && info.state === "ready") return { model: "qingyu-qwen", port: selected };
          // QingYu's resident Qwen goes into standby while the shared service owns the model.
          if (info.state === "standby" && await health(8412) === "standard") return;
          if (info.state === "loading" || info.state === "standby") {
            const remaining = until - Date.now();
            if (remaining > 0) {
              await wait(Math.min(remaining, options.retryMs ?? 1000), undefined, { signal });
              continue;
            }
          }
        }
      }
      throw new QingYuUnavailableError();
    }
    const primary = await health(8412);
    if (primary === "standard") return;
    if (selected === 8412 && primary === "absent") {
      // The shared Qwen preset uses the resident worker when the standard
      // service is absent. Never silently pick SenseVoice instead.
      return findSharedLocalAsr({ ...options, selected: 18412, waitMs: Math.max(0, until - Date.now()) });
    }
    if (primary && primary !== "absent" && xasrReady(primary)) return { model: "qingyu-xasr", port: 8412 };
    if (primary !== "absent") return senseVoiceReady(primary) ? { model: "qingyu-sensevoice", port: 8412 } : undefined;
    const [qwen, sense] = await Promise.all([health(18412), health(18413)]);
    const resident = qwen && typeof qwen === "object" && isQwen(qwen) ? qwen : undefined;
    if (resident?.ok === true && resident.state === "ready") return { model: "qingyu-qwen", port: 18412 };
    if (typeof sense === "object" && senseVoiceReady(sense)) return { model: "qingyu-sensevoice", port: 18413 };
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
