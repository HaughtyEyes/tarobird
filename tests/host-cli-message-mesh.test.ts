import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { networkCanonical } from "../src/client-protocol/private-network.js";
import { runHostCli } from "../src/host-cli/cli.js";
import { HostCliError, LocalHostClient } from "../src/host-cli/client.js";

vi.mock("../src/host-cli/paths.js", async original => ({
  ...await original<typeof import("../src/host-cli/paths.js")>(),
  resolveHostDirectory: async () => "mesh-fixture",
}));
vi.mock("../src/host-cli/setup.js", async original => ({
  ...await original<typeof import("../src/host-cli/setup.js")>(),
  requireInitialized: async () => undefined,
}));

const route = "/api/bot-messages/mesh";
const off = { enabled: false, revision: "a".repeat(64) };
const on = { enabled: true, revision: "b".repeat(64) };
const proof = { nonce: "fixture-nonce", signature: "fixture-signature" };
const request = vi.fn<LocalHostClient["request"]>();
const deviceAction = vi.fn(async () => proof);
const close = vi.fn();
const mesh = (...args: string[]) => runHostCli(["messages", "mesh", ...args]);

beforeEach(() => {
  vi.stubEnv("TAROBOT_INSTANCE", undefined);
  vi.stubEnv("TAROBOT_ACTIVE_INSTANCE", undefined);
  request.mockReset();
  deviceAction.mockClear();
  close.mockClear();
  vi.spyOn(LocalHostClient, "connect").mockResolvedValue({ request, deviceAction, close } as unknown as LocalHostClient);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("reads the owner setting as JSON without signing or writing", async () => {
  request.mockResolvedValueOnce(off);
  await mesh("--json");
  expect(request.mock.calls).toEqual([[route]]);
  expect(deviceAction).not.toHaveBeenCalled();
  expect(console.log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(off, null, 2));
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  { flag: "on", current: off, after: on },
  { flag: "off", current: on, after: off },
])("signs the revision-checked change to $flag and returns the GET read-back", async ({ flag, current, after }) => {
  // The POST response is not used as the final state.
  request.mockResolvedValueOnce(current).mockResolvedValueOnce(current).mockResolvedValueOnce(after);
  await mesh("--enabled", flag, "--json");
  const command = { operation: "bot-message-mesh", enabled: after.enabled, revision: current.revision };
  expect(deviceAction).toHaveBeenCalledExactlyOnceWith({
    operation: "bot-message-grant",
    target: createHash("sha256").update(networkCanonical(command)).digest("hex"),
  });
  expect(request.mock.calls).toEqual([[route], [route, "POST", { command, proof }], [route]]);
  expect(console.log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(after, null, 2));
  expect(close).toHaveBeenCalledOnce();
});

it("skips an update when the requested state already holds", async () => {
  request.mockResolvedValueOnce(on);
  await mesh("--enabled", "on");
  expect(request.mock.calls).toEqual([[route]]);
  expect(deviceAction).not.toHaveBeenCalled();
});

it("rejects an invalid revision before signing an update", async () => {
  request.mockResolvedValueOnce({ ...off, revision: "invalid" });
  await expect(mesh("--enabled", "on")).rejects.toBeInstanceOf(ZodError);
  expect(request.mock.calls).toEqual([[route]]);
  expect(deviceAction).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  new HostCliError("bot_message_mesh_conflict", 409),
  new Error("connection lost after write"),
])("surfaces %s without replaying the update", async error => {
  request.mockResolvedValueOnce(off).mockRejectedValueOnce(error);
  await expect(mesh("--enabled", "on")).rejects.toBe(error);
  expect(request.mock.calls.map(([, method]) => method)).toEqual([undefined, "POST"]);
  expect(console.log).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("fails if the requested setting differs from read-back, without another write", async () => {
  request.mockResolvedValueOnce(off).mockResolvedValueOnce(on).mockResolvedValueOnce(off);
  await expect(mesh("--enabled", "on")).rejects.toThrow("bot_message_mesh_unconfirmed");
  expect(request.mock.calls.map(([, method]) => method)).toEqual([undefined, "POST", undefined]);
  expect(console.log).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("asks the operator to update an older Host", async () => {
  request.mockRejectedValueOnce(new HostCliError("not_found", 404));
  await expect(mesh()).rejects.toThrow("Update this host");
  expect(close).toHaveBeenCalledOnce();
});

it.each(["TAROBOT_INSTANCE", "TAROBOT_ACTIVE_INSTANCE"])("rejects a Bot controller using %s", async key => {
  vi.stubEnv(key, "fixture-bot");
  await expect(mesh()).rejects.toThrow("bot_message_grant_requires_owner_controller");
  await expect(mesh("--enabled", "on")).rejects.toThrow("bot_message_grant_requires_owner_controller");
  expect(LocalHostClient.connect).not.toHaveBeenCalled();
});

it.each([
  { args: ["--enabled", "true"], error: "enabled_must_be_on_or_off" },
  { args: ["--enabled", "on", "--enabled", "off"], error: "不能重复 --enabled" },
  { args: ["--host", "peer"], error: "不支持 --host" },
  { args: ["--yes"], error: "不支持 --yes" },
  { args: ["peer"], error: "messages send|wait|allow|revoke|grants|pair|mesh|steering" },
])("rejects unsupported arguments $args before connecting", async ({ args, error }) => {
  await expect(mesh(...args)).rejects.toThrow(error);
  expect(LocalHostClient.connect).not.toHaveBeenCalled();
});

it("documents local ordinary Bots, cross-host opt-in and manual grants", async () => {
  await mesh("--help");
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("messages mesh [--enabled on|off] [--json]"));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("local ordinary Bots"));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("enable on both ends"));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Existing pair and individual grants still apply when off"));
  expect(LocalHostClient.connect).not.toHaveBeenCalled();
});
