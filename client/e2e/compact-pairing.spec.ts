import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import QRCode from "qrcode";
import type { ViteDevServer } from "vite";
import { encodeCompactPairing } from "../../src/client-protocol/compact-pairing.js";
import type { Route } from "../../src/client-protocol/routes.js";
import { createServer } from "./fixtures/vite.js";

const key = "MCowBQYDK2VwAyEAAAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", invite = Buffer.alloc(32, 7).toString("base64url");
const ca = Buffer.alloc(396, 1).toString("base64"), newCa = Buffer.alloc(396, 2).toString("base64");
const sha = (der: Uint8Array) => createHash("sha256").update(der).digest(), digest = (authority: string) => sha(Buffer.from(authority, "base64")).toString("base64");
const lan = "https://192.168.1.50:8788", tailscale = "https://100.64.0.1:8788";
const code = (routes: Route[]) => encodeCompactPairing({ hubPublicKey: key, invite, deployment: "computer", routes }, sha);
const image = async (text: string) => ({ name: "connection.png", mimeType: "image/png", buffer: await QRCode.toBuffer(text, { scale: 6, margin: 4, errorCorrectionLevel: "M" }) });

// The bare fixture has no styles; screenshots load the App's own.
const styles = process.env.SHOTS ? [...readFileSync(path.resolve("src/main.tsx"), "utf8").matchAll(/^import "\.(\/[\w-]+\.css)";$/gm)].map(match => `/src${match[1]}`) : [];
let server: ViteDevServer;
test.beforeAll(async () => { server = await createServer({ server: { host: "127.0.0.1", port: 0 } }); await server.listen(); });
test.afterAll(async () => { await server?.close(); });

type Calls = { authority: { origin: string; sha256: string }[]; http: { origin: string; path: string; certificateAuthority?: string }[]; saved?: Route[] };
/** A native shell whose addresses present the given certificate, or an error code. */
async function open(page: Page, presents: Record<string, string>) {
  await page.goto(server.resolvedUrls!.local[0] + "e2e/fixtures/native-transport.html");
  await page.waitForFunction(() => !!window.nativeTransportFixture);
  if (process.env.SHOTS) await page.evaluate(async files => {
    await Promise.all(files.map(file => import(file)));
    // As in the App, a component's styles come after the shared ones.
    for (const style of document.head.querySelectorAll<HTMLElement>("style[data-vite-dev-id]")) if (!files.some(file => style.dataset.viteDevId!.endsWith(file))) document.head.append(style);
  }, styles);
  await page.evaluate(({ key, presents }) => {
    const fixture = window.nativeTransportFixture, calls: Calls = { authority: [], http: [] }, paths = new Map<string, string>(); let allocated = 0;
    Object.assign(window, { compactCalls: calls });
    fixture.mockIPC((cmd, args) => {
      if (cmd === "net_allocate") return `op-${++allocated}`;
      if (cmd === "net_authority") {
        const input = args as Calls["authority"][number]; calls.authority.push({ ...input });
        const answer = presents[input.origin] ?? "native_host_unreachable";
        if (/^[a-z_]+$/.test(answer)) throw new Error(answer);
        return answer;
      }
      if (cmd === "net_http_open") {
        const { origin, path, certificateAuthority } = args!.input as Calls["http"][number]; calls.http.push({ origin, path, certificateAuthority });
        paths.set(String(args!.id), path); return { status: 200, headers: [] };
      }
      if (cmd === "net_http_read") {
        const id = String(args!.id), path = paths.get(id); paths.delete(id);
        return path ? new TextEncoder().encode(JSON.stringify(path === "/health" ? { ok: true, publicKey: key, pairingInvites: 1 } : { code: "12345678", expiresAt: Date.now() + 300_000, hubPublicKey: key })).buffer : new ArrayBuffer(0);
      }
      if (cmd === "device_create") return { deviceId: "device_compact", keyRef: "device_compact", publicKey: key };
    });
    fixture.renderPairing({ localHostReady: true, save: async identity => { calls.saved = structuredClone(identity.routes); } });
  }, { key, presents });
  await page.getByRole("button", { name: /^连接(已有主机|另一台电脑)$/ }).click();
}
const calls = (page: Page) => page.evaluate(() => (window as unknown as { compactCalls: Calls }).compactCalls);
const routes: Route[] = [{ name: "Direct", url: lan, certificateAuthority: ca }, { name: "Tailscale", url: tailscale, certificateAuthority: ca }];

test("a scanned compact code pairs like an older one, and contacts nothing before the confirmation", async ({ page }) => {
  await open(page, { [tailscale]: ca });
  await page.getByRole("button", { name: "导入二维码图片", exact: true }).click();
  await page.getByLabel("二维码图片", { exact: true }).setInputFiles(await image(code(routes)));
  const pair = page.getByRole("button", { name: "配对此设备", exact: true });
  await expect(pair).toBeVisible();
  await expect(page.locator(".pairing-card")).toContainText("192.168.1.50");
  expect(await calls(page)).toEqual({ authority: [], http: [] });

  await pair.click();
  await expect(page.getByLabel("配对码", { exact: true })).toHaveText("12345678");
  const seen = await calls(page);
  expect(seen.authority.map(call => call.origin).sort()).toEqual([tailscale, lan].sort());
  expect(new Set(seen.authority.map(call => call.sha256))).toEqual(new Set([digest(ca)]));
  expect(seen.http[0], "the first request goes where the certificate was found").toEqual({ origin: tailscale, path: "/health", certificateAuthority: ca });
  expect(new Set(seen.http.map(call => call.certificateAuthority)), "and none is ever sent without it").toEqual(new Set([ca]));
  expect(seen.saved, "the address that did not answer keeps the host's certificate too").toEqual([routes[1], routes[0]]);
});

for (const [name, answer, message] of [
  ["another computer answers there", "tls_identity_mismatch", "主机身份校验未通过"],
  ["a wrong certificate comes back", newCa, "主机身份校验未通过"],
  ["nothing answers there", "native_connection_refused", ""],
] as const) test(`no request is sent when ${name}`, async ({ page }) => {
  await open(page, { [lan]: answer });
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill(code([routes[0]!]));
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await page.getByRole("button", { name: "配对此设备", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(message || /./);
  const seen = await calls(page);
  expect(seen).toMatchObject({ authority: [{ origin: lan, sha256: digest(ca) }], http: [] });
  expect(seen.saved).toBeUndefined();
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `compact-${answer === newCa ? "other-certificate" : answer}.png`) });
});

test("a code from a later version asks for an update and keeps the page open", async ({ page }) => {
  await open(page, {});
  await page.getByRole("button", { name: "粘贴连接信息", exact: true }).click();
  await page.getByLabel("配对信息", { exact: true }).fill("TAROCUB://PAIR/4/0000");
  await page.getByRole("button", { name: "使用配对信息", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("这个连接码需要更新版本的 TaroBird 才能读取。请先更新这台设备上的 TaroBird。");
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, "compact-newer.png") });
});

test.describe("updating the address of a host already connected", () => {
  const image45 = () => image(code([{ ...routes[0]!, url: "https://192.168.1.77:8788", certificateAuthority: newCa }]));
  async function settings(page: Page, saved: string, answer: string) {
    await open(page, {});
    await page.evaluate(({ key, saved, answer, lan, shots }) => {
      const fixture = window.nativeTransportFixture as any, calls = (window as unknown as { compactCalls: Calls }).compactCalls;
      document.body.replaceChildren();
      const connection = new fixture.HubConnection({ deviceId: "device_phone", name: "Phone", publicKey: "device", hubPublicKey: key, routes: [{ name: "Direct", url: lan, certificateAuthority: saved }] });
      connection.state = { ...connection.state, status: "offline" };
      connection.updateRoutes = async (next: Route[]) => { calls.saved = structuredClone(next); };
      fixture.mockIPC(async (cmd: string, args: any) => {
        if (cmd === "net_allocate") return "op";
        if (cmd === "net_authority") { calls.authority.push({ ...args }); await new Promise(resolve => setTimeout(resolve, shots ? 1500 : 400)); if (/^[a-z_]+$/.test(answer)) throw new Error(answer); return answer; }
        if (cmd === "net_http_open") throw new Error("native_host_unreachable");
      });
      fixture.renderConnectionPanel(connection);
    }, { key, saved, answer, lan, shots: !!process.env.SHOTS });
    await page.getByRole("button", { name: "扫描二维码更新连接", exact: true }).click();
    await page.getByLabel("二维码图片", { exact: true }).setInputFiles(await image45());
  }
  const confirm = (page: Page) => page.getByRole("dialog", { name: "更新此主机的连接？", exact: true });
  const shot = async (page: Page, name: string) => { if (process.env.SHOTS) { await page.waitForTimeout(700); await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }); } };

  test("uses the saved certificate when it is still the same", async ({ page }) => {
    await settings(page, newCa, "native_host_unreachable");
    await expect(confirm(page)).toContainText("https://192.168.1.77:8788");
    await confirm(page).getByRole("button", { name: "更新连接", exact: true }).click();
    await expect.poll(async () => (await calls(page)).saved).toEqual([{ name: "Direct", url: "https://192.168.1.77:8788", certificateAuthority: newCa }]);
    expect((await calls(page)).authority).toEqual([]);
  });
  test("reads a new certificate before asking", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await settings(page, ca, newCa);
    await expect(page.getByText("正在核对主机证书…", { exact: true })).toBeVisible(); await shot(page, "compact-checking");
    await expect(confirm(page)).toContainText("https://192.168.1.77:8788"); await shot(page, "compact-confirm");
    await confirm(page).getByRole("button", { name: "更新连接", exact: true }).click();
    await expect.poll(async () => (await calls(page)).saved).toContainEqual({ name: "Direct", url: "https://192.168.1.77:8788", certificateAuthority: newCa });
  });
  test("saves nothing when the certificate cannot be read", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await settings(page, ca, "native_connection_refused");
    await expect(page.locator(".error-text")).toHaveText(/./); await shot(page, "compact-unreachable");
    await expect(confirm(page)).toHaveCount(0);
    expect((await calls(page)).saved).toBeUndefined();
  });
});
