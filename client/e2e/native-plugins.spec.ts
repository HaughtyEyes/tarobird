import { expect, test } from "@playwright/test";
import type { ViteDevServer } from "vite";
import { createServer } from "./fixtures/vite.js";

// Real Plugin Center and chat picker; only Electron's bridge is a stand-in.
// Main's own checks and dialogs are covered by electron/tests/native-plugins.test.mjs.
const plugin = { id: "tarobird.fixture", enabled: true, version: "1.0.0", name: { zh: "会议测试", en: "Meeting fixture" },
  description: { zh: "测试用本机程序插件。", en: "Fixture." }, permissions: ["microphone", "conversations"] };
const html = `<!doctype html><html lang="zh-CN" data-theme="light" data-palette="mono"><body><div id="root" style="padding:24px"></div><script type="module">
const listeners={},f=window.nativePlugins={calls:[],answers:[],plugins:[],failure:undefined,
  push(){for(const receive of listeners['native-plugins']??[])receive({supported:true,plugins:structuredClone(f.plugins)});},
  request(value){f.receive(value);}};
window.tarobotDesktop={version:1,engine:'electron',platform:'darwin',openSocket:async()=>{},
  on:(name,receive)=>{(listeners[name]??=[]).push(receive);return()=>{};},
  installNativePlugin:async file=>{f.calls.push(['install',file.name]);if(f.failure)throw new Error(f.failure);if(f.cancel)return{installed:false};
    f.plugins=[${JSON.stringify(plugin)}];f.push();return{installed:true,id:'${plugin.id}',action:'install'};},
  hostPlugins:receive=>{f.receive=receive;return()=>{};},answerPlugin:(id,response)=>f.answers.push([id,response]),
  invoke:async(command,args)=>{if(!command.startsWith('native_plugin'))return null;f.calls.push([command,args]);if(f.failure)throw new Error(f.failure);
    if(command==='native_plugin_enable'){f.plugins[0].enabled=args.enabled;f.push();}
    if(command==='native_plugin_remove'){f.plugins=[];f.push();return{removed:true};}
    return command==='native_plugins_read'?{supported:true,plugins:structuredClone(f.plugins)}:null;}};
await import('/src/styles.css');
const [{createElement:h,Fragment},{createRoot},{PluginsView},{PluginConversationBridge}]=await Promise.all([import('react'),import('react-dom/client'),import('/src/PluginsPanel.tsx'),import('/src/PluginConversationBridge.tsx')]);
const chat=(id,title,botIds,extra={})=>({id,title,type:'direct',botIds,createdAt:1,updatedAt:1,lastSeq:0,...extra});
const connection={isClosed:false,isReadOnly:false,subscribe:()=>()=>{},identity:{},state:{status:'online',user:{id:'owner'},avatars:[],conversations:[],
  bots:[{id:'online',name:'年报助手',engine:'codex',online:true},{id:'offline',name:'离线助手',engine:'codex',online:false}]},
  cache:{conversations:async()=>[chat('report','年报问答',['online']),chat('away','离线会话',['offline']),chat('team','群组',['online','offline'],{type:'group'})],conversation:async()=>undefined,messages:async()=>[],outbox:async()=>[],subscribeDrafts:()=>()=>{},draftPreviews:async()=>undefined}};
f.entries=[{host:{id:'host',registrationId:'registration',name:'测试主机',state:'ready'},connection}];
createRoot(document.getElementById('root')).render(h(Fragment,null,h(PluginsView,{platform:'desktop'}),h(PluginConversationBridge,{entries:f.entries,ready:true})));
</script></body></html>`;
let server: ViteDevServer, url: string;
test.beforeAll(async () => {
  server = await createServer({ plugins: [{ name: "native-plugin-fixture", configureServer(vite) {
    vite.middlewares.use(async (request, response, next) => {
      if (request.url !== "/__native_plugins") return next();
      response.setHeader("Content-Type", "text/html"); response.end(await vite.transformIndexHtml("/__native_plugins", html));
    });
  } }], server: { host: "127.0.0.1", port: 0 } });
  await server.listen(); url = server.resolvedUrls!.local[0] + "__native_plugins";
});
test.afterAll(async () => { await server.close(); });
type Fixture = { calls: unknown[][]; answers: unknown[][]; plugins: { enabled: boolean; problem?: string }[]; failure?: string; cancel?: boolean; push(): void; request(value: unknown): void; receive?: unknown };
type FixtureWindow = Window & { nativePlugins: Fixture };

test("a native package goes to main, then opens, turns off and is removed from the Plugin Center", async ({ page }) => {
  await page.goto(url);
  const pick = async (content: string, name = "meeting.tarobird-plugin") => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "从文件安装", exact: true }).click();
    await (await chooser).setFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(content) });
  };
  const calls = () => page.evaluate(() => (window as unknown as FixtureWindow).nativePlugins.calls.filter(([name]) => name !== "native_plugins_read"));
  const set = (change: Partial<Fixture>) => page.evaluate(value => { Object.assign((window as unknown as FixtureWindow).nativePlugins, value); }, change);
  const native = '{"format":"tarobird-native-plugin","schemaVersion":1}', card = page.locator('[data-native-plugin="true"]');

  await set({ failure: "native_plugin_untrusted" });
  await pick(native);
  await expect(page.getByRole("alert")).toContainText("没有有效的 TaroBird 官方签名");
  await set({ failure: undefined, cancel: true });
  await pick(native);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /^已安装/ })).toContainText("0");
  await set({ cancel: false });
  await pick(native);
  await expect(page.getByRole("status").filter({ hasText: "已安装插件「会议测试」" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^已安装/ })).toHaveAttribute("aria-selected", "true");
  await expect(card).toContainText("本机程序插件 · v1.0.0"); await expect(card).toContainText("麦克风");
  await expect(page.getByText("网页插件运行在独立隔离沙箱内")).toBeVisible();

  await card.getByRole("button", { name: "打开", exact: true }).click();
  await set({ failure: "native_plugin_busy" });
  await card.getByRole("button", { name: "停用", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("插件正在使用中");
  await set({ failure: undefined });
  await card.getByRole("button", { name: "停用", exact: true }).click();
  await expect(card).toContainText("已停用"); await expect(card.getByRole("button", { name: "打开", exact: true })).toHaveCount(0);
  await page.evaluate(() => { const f = (window as unknown as FixtureWindow).nativePlugins; f.plugins[0]!.problem = "native_plugin_modified"; f.push(); });
  await expect(card).toContainText("插件文件已损坏或被修改"); await expect(card.getByRole("button")).toHaveText(["移除"]);
  await page.getByLabel("搜索插件").fill("没有这个"); await expect(card).toHaveCount(0);
  await page.getByLabel("搜索插件").fill("会议"); await expect(card).toHaveCount(1);
  await card.getByRole("button", { name: "移除", exact: true }).click();
  await expect(card).toHaveCount(0);
  expect(await calls()).toEqual([["install", "meeting.tarobird-plugin"], ["install", "meeting.tarobird-plugin"], ["install", "meeting.tarobird-plugin"],
    ["native_plugin_open", { id: "tarobird.fixture" }], ["native_plugin_enable", { id: "tarobird.fixture", enabled: false }],
    ["native_plugin_enable", { id: "tarobird.fixture", enabled: false }], ["native_plugin_remove", { id: "tarobird.fixture" }]]);

  // Anything else stays on the sandboxed HTML path and never reaches main.
  await pick("<!doctype html><title>x</title>", "x.html");
  await expect(page.getByRole("alert")).toBeVisible();
  expect((await calls()).filter(([name]) => name === "install")).toHaveLength(3);
});

test("a plugin's chat request lists only direct chats with an online Bot and returns the chosen one", async ({ page }) => {
  await page.goto(url);
  await page.waitForFunction(() => (window as unknown as FixtureWindow).nativePlugins?.receive);
  const ask = (id: string) => page.evaluate(id => (window as unknown as FixtureWindow).nativePlugins.request({ id, kind: "pick", plugin: { id: "tarobird.fixture", name: "会议测试" } }), id);
  const answers = () => page.evaluate(() => (window as unknown as FixtureWindow).nativePlugins.answers);
  await ask("first");
  const dialog = page.getByRole("dialog", { name: "为「会议测试」选择会话" });
  await expect(dialog.getByText("年报问答")).toBeVisible();
  await expect(dialog.getByText("离线会话")).toHaveCount(0); await expect(dialog.getByText("群组")).toHaveCount(0);
  await ask("second");
  expect(await answers()).toEqual([["second", { ok: false, code: "chooser_busy" }]]);
  await expect(dialog.getByRole("button", { name: "使用此会话" })).toBeDisabled();
  await dialog.getByText("年报问答").click();
  await dialog.getByRole("button", { name: "使用此会话" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await answers()).at(-1)).toEqual(["first", { ok: true, result: { hostId: "host", registrationId: "registration", userId: "owner",
    conversationId: "report", botId: "online", title: "年报问答", botName: "年报助手", engine: "codex" } }]);
  await ask("third");
  await dialog.getByRole("button", { name: "取消选择会话" }).click();
  expect((await answers()).at(-1)).toEqual(["third", { ok: false, code: "cancelled" }]);
});
