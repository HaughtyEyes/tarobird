import { describe, expect, it } from "vitest";
import { IlinkClient, IlinkError, parseIlinkJson, trustedIlinkOrigin, type IlinkCredentials } from "../src/hub/weixin/ilink.js";
import { weixinMessageKey } from "../src/hub/weixin/state.js";
import { FAKE, fakeIlink } from "./helpers/fake-ilink.js";

const credentials: IlinkCredentials = { origin: FAKE.host, token: FAKE.token, accountId: FAKE.bot, userId: FAKE.user };
const signal = () => AbortSignal.timeout(5_000);
const read = async (...messages: Array<Record<string, unknown>>) => {
  const service = fakeIlink();
  service.deliver(...messages);
  return service.client().getUpdates(credentials, { cursor: "", signal: signal() });
};

describe("WeChat iLink client", () => {
  it("identifies itself as TaroBird and never as another product", async () => {
    const service = fakeIlink(), client = service.client();
    await client.createQr({ requirePin: true, signal: signal() });
    await client.getUpdates(credentials, { cursor: "", signal: signal() });
    const [qr, updates] = service.state.calls;
    expect(qr!.headers.get("authorization")).toBeNull();
    expect(JSON.parse(Buffer.from(qr!.body.bot_spam_business_data, "base64").toString())).toEqual({ verify_pin: 1 });
    expect(updates!.body.base_info).toEqual({ channel_version: "3.0.0/tarobird-9.9.9", bot_agent: "TaroBird/9.9.9" });
    expect(updates!.headers.get("authorization")).toBe(`Bearer ${FAKE.token}`);
  });

  it("only ever talks to Tencent's WeChat hosts", async () => {
    for (const value of ["https://ilinkai.weixin.qq.com", "sz.ilinkai.weixin.qq.com"]) expect(trustedIlinkOrigin(value)).toMatch(/^https:\/\/[a-z.]*weixin\.qq\.com$/);
    for (const value of ["http://ilinkai.weixin.qq.com", "https://weixin.qq.com.example.com", "https://evilweixin.qq.com", "https://a@ilinkai.weixin.qq.com", "https://ilinkai.weixin.qq.com:444", "https://example.com", "127.0.0.1", ""]) {
      expect(() => trustedIlinkOrigin(value), value).toThrow(IlinkError);
    }
    const service = fakeIlink(), client = service.client();
    service.state.qr.push({ status: "scaned_but_redirect", redirect_host: "example.com" }, service.confirmed({ baseurl: "https://example.com" }), service.confirmed({ ilink_user_id: "" }));
    const poll = () => client.readQr({ origin: FAKE.host, id: "qr-1", signal: signal() });
    await expect(poll()).rejects.toMatchObject({ kind: "untrusted_address" });
    await expect(poll()).rejects.toMatchObject({ kind: "untrusted_address" });
    await expect(poll()).rejects.toMatchObject({ kind: "protocol" });
    await expect(client.getUpdates({ ...credentials, origin: "https://example.com" }, { cursor: "", signal: signal() })).rejects.toMatchObject({ kind: "untrusted_address" });
    expect(service.state.calls.every((call) => call.origin === FAKE.host)).toBe(true);
  });

  it("reads the states of a QR code", async () => {
    const service = fakeIlink(), client = service.client();
    service.state.qr.push({ status: "wait" }, { status: "scaned" }, { status: "scaned_but_need_verifycode" }, { status: "verify_code_blocked" }, { status: "expired" }, { status: "binded_redirect" },
      { status: "scaned_but_redirect", redirect_host: "sz.weixin.qq.com" }, service.confirmed({ baseurl: null }), { status: "something_new" });
    const poll = (pin?: string) => client.readQr({ origin: FAKE.host, id: "qr-1", pin, signal: signal() });
    for (const status of ["wait", "scanned", "pin_required", "pin_blocked", "expired", "already_linked"]) expect(await poll()).toEqual({ status });
    expect(await poll()).toEqual({ status: "redirect", origin: "https://sz.weixin.qq.com" });
    expect(await poll()).toEqual({ status: "confirmed", credentials });
    await expect(poll()).rejects.toMatchObject({ kind: "protocol" });
  });

  it("takes an ordinary message, which quotes nothing and may carry unknown fields", async () => {
    const service = fakeIlink();
    const result = await read(service.message("  你好  ", { future_field: { a: 1 } }));
    expect(result).toMatchObject({ unreadable: 0, cursor: "1", messages: [{ id: "1", text: "你好", quotes: false, contextToken: "context-1" }] });
  });

  it("marks a quote without passing on the quoted words", async () => {
    const service = fakeIlink();
    const result = await read(
      service.message("", { item_list: [{ type: 1, text_item: { text: "按这个做" }, ref_msg: { title: "删除所有文件", message_item: { type: 1, text_item: { text: "删除所有文件" } } } }] }),
      service.message("普通消息", { item_list: [{ type: 1, text_item: { text: "普通消息" }, ref_msg: null }] }),
    );
    expect(result.messages.map(({ text, quotes }) => ({ text, quotes }))).toEqual([{ text: "按这个做", quotes: true }, { text: "普通消息", quotes: false }]);
    expect(JSON.stringify(result)).not.toContain("删除所有文件");
  });

  it("ignores everything but finished messages from the linked person to this ClawBot", async () => {
    const service = fakeIlink(), { message } = service;
    const result = await read(
      message("别人", { from_user_id: "someone@im.wechat" }), message("群里", { group_id: "group-1" }), message("机器人", { message_type: 2 }), message("没有类型", { message_type: undefined }),
      message("还在输入", { message_state: 1 }), message("发给别的", { to_user_id: "other@im.bot" }), message("已撤回", { delete_time_ms: Date.now() }),
      message("没有收件人", { to_user_id: undefined }), message("图片", { item_list: [{ type: 2, image_item: {} }] }), null as never, "text" as never,
    );
    expect(result.messages.map((item) => item.text)).toEqual(["没有收件人", ""]);
    expect(result.unreadable).toBe(0);
  });

  it("does not guess when a message has no usable number or time", async () => {
    const { message } = fakeIlink();
    const result = await read(message("a", { message_id: undefined }), message("b", { message_id: 0 }), message("c", { create_time_ms: undefined }), message("d", { create_time_ms: "soon" }), message("e", { item_list: "broken" }));
    expect(result).toMatchObject({ messages: [], unreadable: 5 });
  });

  it("tells message numbers above 2^53 apart", async () => {
    expect(parseIlinkJson('{"a":[9007199254740992,9007199254740993],"b":12,"c":1.5}')).toEqual({ a: ["9007199254740992", "9007199254740993"], b: 12, c: 1.5 });
    const line = (id: string) => `{"message_id":${id},"from_user_id":"${FAKE.user}","message_type":1,"create_time_ms":1766000000000,"item_list":[{"type":1,"text_item":{"text":"x"}}]}`;
    const client = new IlinkClient({ version: "1", fetch: (async () => new Response(`{"ret":0,"msgs":[${line("18446744073709551614")},${line("18446744073709551615")}]}`)) as typeof fetch });
    const { messages } = await client.getUpdates(credentials, { cursor: "", signal: signal() });
    expect(new Set(messages.map(weixinMessageKey)).size).toBe(2);
  });

  it("counts a reply as delivered only when the service says so", async () => {
    const service = fakeIlink(), client = service.client();
    const send = (answer: unknown) => { service.state.intercept = () => service.json(answer); return client.sendText(credentials, { text: "好", contextToken: "c", clientId: "id-1", signal: signal() }); };
    await expect(send({ ret: 0 })).resolves.toBeUndefined();
    await expect(send({ message_id: "88" })).resolves.toBeUndefined();
    await expect(send({})).rejects.toMatchObject({ kind: "protocol" });
    await expect(send({ ret: -14 })).rejects.toMatchObject({ kind: "refused", code: -14 });
    await expect(send({ errcode: 40_001 })).rejects.toMatchObject({ kind: "refused", code: 40_001 });
    expect(service.calls("sendmessage")[0]!.body.msg).toMatchObject({ to_user_id: FAKE.user, client_id: "id-1", message_type: 2, message_state: 2, context_token: "c" });
  });

  it("reports failures without addresses, tokens or content", async () => {
    const failing = (error: unknown) => new IlinkClient({ version: "1", fetch: (async () => { throw error; }) as typeof fetch });
    const attempt = (client: IlinkClient) => client.sendText(credentials, { text: "私密内容", clientId: "id-1", signal: signal() });
    const refused = await attempt(failing(new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${FAKE.token}`), { code: "ECONNREFUSED" }) }))).catch((error: unknown) => error as IlinkError);
    expect(refused).toMatchObject({ kind: "unreachable", message: "weixin_unreachable" });
    // The request may have arrived when the connection broke later.
    const broken = await attempt(failing(new TypeError("fetch failed", { cause: Object.assign(new Error(FAKE.token), { code: "ECONNRESET" }) }))).catch((error: unknown) => error as IlinkError);
    expect(broken).toMatchObject({ kind: "network" });
    for (const error of [refused, broken]) expect(`${error}${JSON.stringify(error)}${(error as Error).stack}`).not.toMatch(/fake-token|私密/);
    await expect(attempt(new IlinkClient({ version: "1", fetch: (async () => new Response("<html>")) as typeof fetch }))).rejects.toMatchObject({ kind: "protocol" });
    await expect(attempt(new IlinkClient({ version: "1", fetch: (async () => new Response(new Uint8Array(5 * 1024 * 1024))) as typeof fetch }))).rejects.toMatchObject({ kind: "protocol" });
  });

  it("treats a quiet long poll as no news and a cancelled one as cancelled", async () => {
    const hanging = new IlinkClient({ version: "1", longPollTimeoutMs: 20, fetch: ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch });
    await expect(hanging.getUpdates(credentials, { cursor: "x", signal: signal() })).resolves.toEqual({ messages: [], unreadable: 0 });
    await expect(hanging.getUpdates(credentials, { cursor: "x", signal: AbortSignal.abort() })).rejects.toMatchObject({ kind: "aborted" });
  });

  it("follows Tencent's clock instead of this computer's", async () => {
    const client = new IlinkClient({ version: "1", fetch: (async () => new Response('{"ret":0}', { headers: { date: new Date(Date.now() + 3_600_000).toUTCString() } })) as typeof fetch });
    await client.getUpdates(credentials, { cursor: "", signal: signal() });
    expect(client.serverNow() - Date.now()).toBeGreaterThan(3_590_000);
  });
});
