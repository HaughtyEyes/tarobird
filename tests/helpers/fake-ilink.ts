import { setTimeout as delay } from "node:timers/promises";
import { IlinkClient } from "../../src/hub/weixin/ilink.js";

/** Made-up identities. No test here ever reaches Tencent. */
export const FAKE = { host: "https://ilinkai.weixin.qq.com", token: "fake-token-1", user: "fake_owner@im.wechat", bot: "fake_bot@im.bot", qr: "https://liteapp.weixin.qq.com/q/fake" };

type Sent = { text: string; contextToken?: string; clientId: string };
/** A stand-in for the service: it keeps every message, and a client that asks
 * again from an older position gets them again, as after a crash. */
export function fakeIlink(options: { holdMs?: number } = {}) {
  const messages: Array<Record<string, unknown>> = [];
  const state = {
    qr: [] as Array<Record<string, unknown> | ((url: URL) => Record<string, unknown>)>,
    qrCodes: 0, sent: [] as Sent[], calls: [] as Array<{ endpoint: string; origin: string; body?: any; headers: Headers }>,
    /** Replaces the answer to one call when it returns something. */
    intercept: undefined as undefined | ((endpoint: string, body: any) => Response | Promise<Response> | undefined),
  };
  let nextId = 1;
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { date: new Date().toUTCString() } });
  const fetchFake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input)), signal = init.signal ?? undefined, headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(String(init.body)) : undefined, endpoint = url.pathname.replace("/ilink/bot/", "");
    signal?.throwIfAborted();
    state.calls.push({ endpoint, origin: url.origin, body, headers });
    const replaced = await state.intercept?.(endpoint, body);
    if (replaced) return replaced;
    if (endpoint === "get_bot_qrcode") { state.qrCodes++; return json({ qrcode: `qr-${state.qrCodes}`, qrcode_img_content: FAKE.qr }); }
    if (endpoint === "get_qrcode_status") {
      const next = state.qr.shift();
      if (next) return json(typeof next === "function" ? next(url) : next);
      await delay(5, undefined, { signal });
      return json({ status: "wait" });
    }
    if (headers.get("authorization") !== `Bearer ${FAKE.token}`) return new Response("", { status: 401 });
    if (endpoint === "getupdates") {
      const from = Number(body.get_updates_buf || 0), until = Date.now() + (options.holdMs ?? 20);
      while (messages.length <= from && Date.now() < until) await delay(2, undefined, { signal });
      return json({ ret: 0, msgs: messages.slice(from), get_updates_buf: messages.length ? String(messages.length) : "" });
    }
    if (endpoint === "sendmessage") {
      state.sent.push({ text: body.msg.item_list[0].text_item.text, contextToken: body.msg.context_token, clientId: body.msg.client_id });
      return json({ ret: 0 });
    }
    return json({});
  };
  return {
    state, json,
    client: () => new IlinkClient({ version: "9.9.9", fetch: fetchFake as typeof fetch }),
    texts: () => state.sent.map((item) => item.text),
    calls: (endpoint: string) => state.calls.filter((call) => call.endpoint === endpoint),
    confirmed: (extra: object = {}) => ({ status: "confirmed", bot_token: FAKE.token, ilink_bot_id: FAKE.bot, ilink_user_id: FAKE.user, baseurl: FAKE.host, ...extra }),
    /** What WeChat sends for an ordinary text message, including fields we do not read. */
    message(text: string, extra: Record<string, unknown> = {}) {
      const id = nextId++;
      return { seq: id, message_id: id, from_user_id: FAKE.user, to_user_id: FAKE.bot, message_type: 1, message_state: 2, create_time_ms: Date.now(), session_id: "s", context_token: `context-${id}`, item_list: [{ type: 1, text_item: { text } }], ...extra };
    },
    deliver(...items: Array<Record<string, unknown>>) { messages.push(...items); },
  };
}
