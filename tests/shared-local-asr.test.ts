import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createDefaultTranscribeVoice, MissingSpeechConverterError } from "../src/core/voice.js";
import { QwenAsrSetup } from "../src/runtime/qwen-asr-setup.js";
import { loadGatewayConfiguration } from "../src/gateway/environment.js";
import { NoLocalSpeechError, QingYuUnavailableError, qingYuPort, canShareLocalAsr, findSharedLocalAsr } from "../src/runtime/shared-local-asr.js";

const qwen = { ok: true, state: "ready", model: "Qwen3-ASR-0.6B", service: "qingyu-local-v1" };
const sense = { ok: true, model: "SenseVoiceSmall-int8" };
const absent = () => { throw Object.assign(new Error("not listening"), { code: "ECONNREFUSED" }); };
const roots: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("local voice selection", () => {
  it.each(["ASR_HTTP_URL", "ASR_CLI_PYTHON", "ASR_CLI_SCRIPT", "ASR_SERVICE_COMMAND", "ASR_MODEL_PATH"])("leaves %s and explicit opt-outs alone", key => {
    for (const value of ["", "custom"]) expect(canShareLocalAsr({ [key]: value })).toBe(false);
  });
  it("only a connection refusal permits probing the other ports", async () => {
    for (const response of ["ok", "bad JSON", "{}", new Error("timeout"), new Error("busy")]) {
      const probe = vi.fn(async () => { if (response instanceof Error) throw response; return response; });
      expect(await findSharedLocalAsr({ probe })).toBeUndefined();
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls[0]).toContain(8412);
    }
    expect(await findSharedLocalAsr({ probe: async () => JSON.stringify(sense) })).toEqual({ model: "qingyu-sensevoice", port: 8412 });
  });
  it("requires a recognized ready model on its own port and prefers resident Qwen", async () => {
    const choose = (a: unknown, b: unknown) => findSharedLocalAsr({ probe: async port =>
      port === 8412 ? absent() : JSON.stringify(port === 18412 ? a : b) });
    for (const a of [sense, { ...qwen, service: "unknown" }, { ...qwen, state: "standby" }, { ...qwen, ok: false }, { ...qwen, model: "" }]) {
      expect(await choose(a, { ok: true })).toBeUndefined();
    }
    expect(await choose(null, { ...sense, state: "failed" })).toBeUndefined();
    expect(await choose(qwen, sense)).toEqual({ model: "qingyu-qwen", port: 18412 });
    expect(await choose({ ...qwen, ok: false, state: "standby" }, sense)).toEqual({ model: "qingyu-sensevoice", port: 18413 });
  });
  it("waits for loading only on a recording, rechecks the primary and supports cancellation", async () => {
    let checks = 0;
    const probe = async (port: number) => {
      if (port === 8412) return ++checks > 1 ? "ok" : absent();
      return JSON.stringify(port === 18412 ? { ...qwen, state: "loading", ok: false } : {});
    };
    expect(await findSharedLocalAsr({ probe })).toBeUndefined();
    expect(checks).toBe(1);
    checks = 0;
    expect(await findSharedLocalAsr({ probe, waitMs: 500, retryMs: 1 })).toBeUndefined();
    expect(checks).toBe(2);
    checks = 0;
    const cancel = new AbortController();
    const pending = findSharedLocalAsr({ probe, waitMs: 3000, signal: cancel.signal });
    setTimeout(() => cancel.abort(), 5);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

// Route only the transport to ephemeral loopback listeners. Never depend on
// an operator's real ASR service, home, recording or installed model.
async function fixture(workerPort = 18413, onProbe?: () => void) {
  const home = await mkdtemp(path.join(os.tmpdir(), "asr-share-")); roots.push(home);
  const state = { model: sense as unknown, code: 200, redirectHealth: false, probes: 0, paths: [] as string[], redirected: false };
  const server = http.createServer(async (req, res) => {
    if (req.url === "/other") { state.redirected = true; res.end("unexpected"); return; }
    if (req.url === "/health") {
      state.probes++;
      onProbe?.();
      if (state.redirectHealth) res.writeHead(307, { Location: "/other" });
      res.end(JSON.stringify(state.model)); return;
    }
    let data = ""; for await (const chunk of req) data += chunk;
    state.paths.push(JSON.parse(data).path);
    res.writeHead(state.code, state.code === 307 ? { Location: "/other" } : {});
    res.end("synthetic transcript");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  const original = http.request;
  vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions, cb: (response: http.IncomingMessage) => void) => {
    if (opts.host !== "127.0.0.1" || ![8412, 18412, 18413, 18414].includes(Number(opts.port))) throw new Error("unexpected destination");
    if (opts.port !== workerPort) return absent();
    return original({ ...opts, port: address.port }, cb);
  }) as typeof http.request);
  const watchdog = { recordSuccess: vi.fn(), recordFailure: vi.fn(async () => {}) };
  const oldHttp = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response("old service"));
  const commands: string[] = [];
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home, QINGYU_DATA_DIR: home, TAROBOT_HOST_DIR: home }, watchdog, fetchImpl: oldHttp, httpRetryDelayMs: 1,
    execFileImpl: (file, args, _opts, done) => {
      commands.push(file);
      if (file === "ffprobe") { done(null, "3.5", ""); return; }
      expect(file).toBe("ffmpeg");
      expect(args).toEqual(expect.arrayContaining(["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"]));
      const output = args.at(-1)!;
      Promise.all(["000", "001"].map(n => writeFile(output.replace("%03d", n), "synthetic"))).then(() => done(null, "", ""), err => done(err, "", ""));
    } });
  return { state, transcribe, watchdog, oldHttp, home, commands };
}

it("pins a route for all chunks, cleans WAVs, and separates cached transcripts by route", async () => {
  const { state, transcribe, oldHttp, home, commands } = await fixture();
  const file = path.join(home, "phone.m4a");
  const options = { reuse: { conversationId: "chat", attachmentId: "id" } };
  await writeFile(file, "recording");
  expect(await transcribe(file, options)).toContain("synthetic transcript");
  expect(state.probes).toBe(1);
  expect(state.paths).toHaveLength(2);
  for (const wav of state.paths) { expect(wav).toMatch(/\.wav$/); expect(existsSync(wav)).toBe(false); }
  await transcribe(file, options);
  expect(state.paths).toHaveLength(2);
  state.model = null;
  expect(await transcribe(file, options)).toBe("old service");
  expect(oldHttp).toHaveBeenCalledTimes(1);
  expect(commands.filter(x => x === "ffmpeg")).toHaveLength(1);
});

it("reports a missing converter without forwarding the original recording or starting another provider", async () => {
  const { state, home } = await fixture();
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home }, execFileImpl: (file, _args, _opts, done) => {
    if (file === "ffprobe") return done(null, "2", "");
    expect(file).toBe("ffmpeg");
    done(Object.assign(new Error("missing"), { code: "ENOENT" }), "", "");
  } });
  await expect(transcribe("phone.m4a")).rejects.toBeInstanceOf(MissingSpeechConverterError);
  expect(state.paths).toHaveLength(0);
});

it.each([408, 429, 500, 503, "refused", "timeout"])("allows an HTTP-only local service to recover from %s without a CLI", async first => {
  const { home, state } = await fixture(first === "refused" ? 18413 : 8412);
  state.model = null;
  const request = vi.fn(async () => new Response("recovered"))
    .mockImplementationOnce(async () => {
      if (first === "refused") throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNREFUSED" }) });
      if (first === "timeout") throw new DOMException("timed out", "TimeoutError");
      return new Response("", { status: Number(first) });
    });
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home }, fetchImpl: request,
    httpRetryWindowMs: 1500, httpRetryDelayMs: 1,
    execFileImpl: (file, _args, _opts, done) => { expect(file).toBe("ffprobe"); done(null, "2", ""); } });
  await expect(transcribe("note.ogg")).resolves.toBe("recovered");
  expect(request).toHaveBeenCalledTimes(2);
  expect(state.paths).toHaveLength(0);
});

it("retries only the busy chunk after a slow successful HTTP-only transcription", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  const { state, transcribe, oldHttp, commands } = await fixture(8412);
  state.model = null;
  oldHttp.mockImplementationOnce(async () => {
    now.mockReturnValue(35_000); // The first chunk succeeded after the initial 20 seconds.
    return new Response("first");
  }).mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("second"));
  await expect(transcribe("long.mp4")).resolves.toBe("first\nsecond");
  expect(commands).toEqual(["ffprobe", "ffmpeg"]);
  expect(oldHttp).toHaveBeenCalledTimes(3);
  const parts = oldHttp.mock.calls.map(([, init]) => path.basename(JSON.parse(String(init?.body)).path));
  expect(parts).toEqual(["chunk-000.wav", "chunk-001.wav", "chunk-001.wav"]);
});

it("does not reset an exhausted discovery window between failed chunks", async () => {
  let time = 10_000;
  vi.spyOn(Date, "now").mockImplementation(() => time);
  const { state, transcribe, oldHttp, commands } = await fixture(18412, () => { time += 25_000; });
  state.model = { ...qwen, state: "loading", ok: false };
  oldHttp.mockImplementation(async () => {
    time += 1000;
    return new Response("", { status: 503 });
  });
  await expect(transcribe("long.mp4")).rejects.toThrow("ASR chunk transcription failed");
  expect(oldHttp).toHaveBeenCalledTimes(2);
  expect(commands).toEqual(["ffprobe", "ffmpeg"]);
});

it("cancels an HTTP-only retry delay without issuing another request", async () => {
  const { home, state } = await fixture();
  state.model = null;
  const controller = new AbortController();
  const request = vi.fn(async () => {
    setTimeout(() => controller.abort(), 10);
    return new Response("", { status: 503 });
  });
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home }, fetchImpl: request,
    httpRetryWindowMs: 1500, httpRetryDelayMs: 500,
    execFileImpl: (file, _args, _opts, done) => { expect(file).toBe("ffprobe"); done(null, "2", ""); } });
  await expect(transcribe("note.ogg", { abortSignal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([[400, 1000], [422, 1000], [503, 0]])("does not retry status %i with retry window %i or launch a missing CLI", async (status, window) => {
  const { home, state } = await fixture();
  state.model = null;
  const request = vi.fn(async () => new Response("", { status }));
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home }, fetchImpl: request,
    httpRetryWindowMs: window, httpRetryDelayMs: 1,
    execFileImpl: (file, _args, _opts, done) => { expect(file).toBe("ffprobe"); done(null, "2", ""); } });
  await expect(transcribe("note.ogg")).rejects.toThrow(`ASR HTTP server returned ${status}`);
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not start a missing CLI or wait a second window after QingYu discovery on a new home", async () => {
  // The standby probe consumes the entire window without sleeping in the test.
  const now = vi.spyOn(Date, "now").mockReturnValue(10000);
  const { home, state } = await fixture(18412, () => { now.mockReturnValue(10200); });
  state.model = { ...qwen, state: "loading", ok: false };
  const request = vi.fn(async () => { now.mockReturnValue(10500); throw new Error("unavailable"); })
    .mockImplementationOnce(async () => { throw new Error("unavailable"); });
  const transcribe = createDefaultTranscribeVoice({ env: { HOME: home }, fetchImpl: request,
    httpRetryWindowMs: 200,
    execFileImpl: (file, _args, _opts, done) => { expect(file).toBe("ffprobe"); done(null, "2", ""); } });
  await expect(transcribe("note.ogg")).rejects.toThrow("unavailable");
  expect(request).toHaveBeenCalledTimes(1);
});

it("recognizes silence without failing over or logging it as a service failure", async () => {
  const { state, transcribe, oldHttp, watchdog } = await fixture();
  state.code = 422;
  await expect(transcribe("silent.webm")).rejects.toBeInstanceOf(NoLocalSpeechError);
  expect(oldHttp).not.toHaveBeenCalled();
  expect(watchdog.recordFailure).not.toHaveBeenCalled();
  expect(state.paths.every(wav => !existsSync(wav))).toBe(true);
});

it.each([307, 500, 503])("does not redirect, switch providers or repair on HTTP %i from a shared worker", async code => {
  const { state, transcribe, oldHttp, watchdog, commands } = await fixture();
  state.code = code;
  await expect(transcribe("note.webm")).rejects.toThrow();
  expect(state.redirected).toBe(false);
  expect(state.paths).toHaveLength(2);
  expect(state.paths.every(wav => !existsSync(wav))).toBe(true);
  expect(oldHttp).not.toHaveBeenCalled();
  expect(watchdog.recordFailure).not.toHaveBeenCalled();
  expect(commands).toEqual(["ffprobe", "ffmpeg"]);
});

it("reports a shared service without claiming ownership, and respects on-disk disablement and redirects", async () => {
  const { state, home } = await fixture();
  for (const key of ["ASR_HTTP_URL", "ASR_CLI_PYTHON", "ASR_CLI_SCRIPT", "ASR_SERVICE_COMMAND", "ASR_MODEL_PATH"]) vi.stubEnv(key, undefined);
  vi.stubEnv("PATH", "");
  const setup = new QwenAsrSetup(home, async () => JSON.stringify({ platform: "darwin", supported: true, installed: false,
    pythonPresent: false, modelPresent: false, running: false, managed: false, legacyService: false, activeRequests: null, watchdog: null, autostart: "disabled" }));
  expect(await setup.status()).toMatchObject({ sharedLocal: "qingyu-sensevoice", ffmpegPresent: false, managed: false, installed: false });
  const withoutInstaller = new QwenAsrSetup(home, async () => { throw new Error("no python"); });
  expect(await withoutInstaller.status()).toMatchObject({ sharedLocal: "qingyu-sensevoice", error: "status_unavailable" });
  state.redirectHealth = true;
  expect((await setup.status(undefined, { force: true })).sharedLocal).toBeUndefined();
  expect(state.redirected).toBe(false);
  await mkdir(path.join(home, ".tarobot"));
  await writeFile(path.join(home, ".tarobot", "integrations.env"), "ASR_HTTP_URL=\n");
  state.redirectHealth = false;
  expect((await setup.status(undefined, { force: true })).sharedLocal).toBeUndefined();
  expect(state.probes).toBe(3);
  expect(state.paths).toHaveLength(0);
});

const xasr = { ok: true, service: "qingyu-xasr-v1", model: "X-ASR-zh-en-480ms-int8" };
async function selectEngine(dir: string, port: number, asrMode = "localQwenHTTP") {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "settings.json"), JSON.stringify({ asrMode, localQwenURL: "http://127.0.0.1:" + port + "/" }));
}

it("reads only recognized local choices from the Mac and Windows QingYu stores", async () => {
  const { home } = await fixture();
  const env = { HOME: home, APPDATA: path.join(home, "Roaming") };
  await selectEngine(path.join(home, "Library", "Application Support", "QingYuIME"), 18414);
  await selectEngine(path.join(env.APPDATA, "QingYuIME"), 18413);
  expect(await qingYuPort(env, home, "darwin")).toBe(18414);
  expect(await qingYuPort(env, home, "win32")).toBe(18413);
  for (const [url, mode] of [["http://127.0.0.1:18414", "openai"], ["http://127.0.0.1:9999", "localQwenHTTP"],
    ["http://127.0.0.1:18414@invalid.example", "localQwenHTTP"], ["http://127.0.0.1:18414/extra", "localQwenHTTP"]]) {
    await writeFile(path.join(home, "settings.json"), JSON.stringify({ asrMode: mode, localQwenURL: url }));
    expect(await qingYuPort({ QINGYU_DATA_DIR: home })).toBeUndefined();
  }
  for (const text of ["{", " ".repeat(262145)]) {
    await writeFile(path.join(home, "settings.json"), text);
    expect(await qingYuPort({ QINGYU_DATA_DIR: home })).toBeUndefined();
  }
});

it("checks the selected worker even with all services running and never guesses a replacement", async () => {
  const replies = { 8412: "ok", 18412: JSON.stringify(qwen), 18413: JSON.stringify(sense), 18414: JSON.stringify(xasr) };
  for (const port of [18412, 18413, 18414] as const) {
    const probe = vi.fn(async (n: keyof typeof replies) => replies[n]);
    expect((await findSharedLocalAsr({ selected: port, probe }))?.port).toBe(port);
    expect(probe.mock.calls.map(call => call[0])).toEqual([port]);
  }
  expect(await findSharedLocalAsr({ selected: 8412, probe: async () => JSON.stringify(xasr) }))
    .toEqual({ model: "qingyu-xasr", port: 8412 });
  for (const response of [sense, { ...xasr, ok: false }, { ...xasr, service: "other" }, { ...xasr, state: "loading" }]) {
    await expect(findSharedLocalAsr({ selected: 18414, probe: async () => JSON.stringify(response) })).rejects.toBeInstanceOf(QingYuUnavailableError);
  }
  await expect(findSharedLocalAsr({ selected: 18414, probe: async () => absent() })).rejects.toBeInstanceOf(QingYuUnavailableError);
  expect(await findSharedLocalAsr({ selected: 18412, probe: async n => n === 8412 ? "ok" : JSON.stringify({ ...qwen, state: "standby" }) })).toBeUndefined();
});

it("pins all chunks of a recording, changes on the next recording and never retries through another worker", async () => {
  const { home, transcribe, state, oldHttp } = await fixture(18414);
  state.model = xasr;
  await selectEngine(home, 18414);
  // The worker's last result is still in flight when the next choice is saved.
  const original = state.paths.push.bind(state.paths);
  const change = vi.spyOn(state.paths, "push").mockImplementation((...args: string[]) => {
    if (!state.paths.length) writeFileSync(path.join(home, "settings.json"), JSON.stringify({ asrMode: "localQwenHTTP", localQwenURL: "http://127.0.0.1:18413" }));
    return original(...args);
  });
  const file = path.join(home, "phone.m4a");
  await writeFile(file, "recording");
  const options = { reuse: { conversationId: "chat", attachmentId: "id" } };
  expect(await transcribe(file, options)).toContain("synthetic transcript");
  expect(state.paths).toHaveLength(2);
  change.mockRestore();
  await expect(transcribe(file, options)).rejects.toBeInstanceOf(QingYuUnavailableError);
  expect(state.paths).toHaveLength(2);
  await selectEngine(home, 18414);
  state.code = 503;
  await expect(transcribe(file)).rejects.toThrow();
  expect(state.paths).toHaveLength(4);
  expect(oldHttp).not.toHaveBeenCalled();
});

it("recognizes the complete installer record only when no higher priority setting was supplied", async () => {
  const { home } = await fixture();
  const root = path.join(home, ".tarobot", "integrations", "qwen3-asr");
  const bot = path.join(home, "bot");
  await mkdir(root, { recursive: true }); await mkdir(bot);
  const model = path.join(root, "models", "Qwen3-ASR-0.6B");
  const python = path.join(root, ".venv", "bin", "python");
  const url = "http://127.0.0.1:8412/transcribe";
  const quote = (s: string) => /^[a-zA-Z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", `'"'"'`) + "'";
  const command = [python, path.join(root, "service-control.py"), "--dir", root, "--restart"].map(quote).join(" ");
  const values = { ASR_HTTP_URL: url, ASR_CLI_PYTHON: python, ASR_CLI_SCRIPT: path.join(root, "transcribe.py"), ASR_MODEL_PATH: model, ASR_SERVICE_COMMAND: command };
  const file = path.join(home, ".tarobot", "integrations.env");
  const config = (extra: NodeJS.ProcessEnv = {}) => loadGatewayConfiguration(bot, "a", { HOME: home, ...extra });
  await writeFile(file, Object.entries(values).map(([key, value]) => key + "=" + JSON.stringify(value)).join("\n"));
  expect((await config()).defaultAsrInstall).toBe(false);
  await writeFile(path.join(root, "installation.json"), JSON.stringify({ format: 1, installationId: "test", ready: true, service: true, port: 8412, modelPath: model }));
  expect((await config()).defaultAsrInstall).toBe(true);
  expect((await config({ ASR_HTTP_URL: url })).defaultAsrInstall).toBe(false);
  await writeFile(path.join(bot, "bot.env"), "ASR_HTTP_URL=\n");
  expect((await config()).defaultAsrInstall).toBe(false);
  await rm(path.join(bot, "bot.env"));
  await writeFile(file, "ASR_HTTP_URL=" + url);
  expect((await config()).defaultAsrInstall).toBe(false);
});
