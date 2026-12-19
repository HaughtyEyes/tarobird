import "../../src/styles.css";
import "../../src/brand-theme.css";
import "../../src/palette-tokens.css";
import "../../src/mobile-shell.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Workspace } from "../../src/App.js";
import { HubConnection } from "../../src/connection.js";
import { NetworkManager } from "../../src/NetworkManager.js";
import { NetworkPageContext } from "../../src/network-page.js";
import { ClientCache } from "../../src/storage.js";
import { applyAppearance } from "../../src/appearance.js";
import type { ScreenStatus } from "../../../src/client-protocol/remote-screen.js";
import { installDesktopWindowChrome } from "../../src/desktop-window-chrome.js";

// Real Workspace and cache. Only Host responses/native IPC are replaced.
// No capture, protected operation, native input or real device grants.
const calls: string[] = [];
const display = { id:"display", nativeId:"1", name:"测试显示器", revision:1, x:0, y:0, width:1280, height:720, scale:1, rotation:0 };
const statuses: Record<string, ScreenStatus> = Object.fromEntries(["a", "b"].map(key => [key, {
  supported:true, enabled:true, canManage:false, permission:"view", serverTime:Date.now(), sessions:[],
  desktop:{desktopId:`desktop-${key}`, instanceId:"fixture", loginSession:"fixture", platform:"macos", capture:"granted", accessibility:false, locked:false, displays:[display]},
}])) as Record<string, ScreenStatus>;
const params = new URLSearchParams(location.search);
const resizable = params.has("resizable");
const windows = params.has("windows");
const scale = windows ? devicePixelRatio : 1;
if (!params.has("web")) Object.assign(window, { tarobotDesktop: { version:1, engine:"electron", platform:windows ? "win32" : "darwin", on:()=>()=>{}, openSocket:async()=>{}, invoke:async(command:string, args?: { width:number; height:number }) => {
  calls.push(command);
  if (command === "desktop_window_size" && args && resizable) {
    return (window as unknown as { resizeFixture(w:number, h:number):Promise<void> }).resizeFixture(Math.round(args.width / scale), Math.round(args.height / scale));
  }
  if (command === "desktop_window_read") {
    const width = Math.round(innerWidth * scale), height = Math.round(innerHeight * scale);
    return {x:0,y:0,width,height,outerWidth:width,outerHeight:height,scale,maximized:!resizable && !params.has("fullscreen"),fullscreen:params.has("fullscreen"),resizable:true,work:{x:0,y:0,width:resizable ? 2560 * scale : width,height}};
  }
  if (command === "workbench_browser") return {status:"unsupported"};
  if (command === "desktop_host") return {running:false};
  return null;
} } });
applyAppearance({ theme:"light", palette:"mono", monoAccent:"warm-gray", animations:true });
async function main() {
  const connections = await Promise.all(["a", "b"].map(async key => {
    const cache = new ClientCache(`screen-entry-${key}-${crypto.randomUUID()}`);
    if (params.has("classic")) await cache.savePreferences({ ...await cache.preferences(), desktopLayout: "classic" });
    const conversation = {id:`chat-${key}`,title:`主机 ${key.toUpperCase()} 的工作对话`,type:"direct" as const,ownerId:"owner",botIds:["bot"],archived:false,createdAt:1};
    // ?two: a second conversation on each Host, for the viewer that follows the Host across conversations.
    const second = {...conversation,id:`chat-${key}-2`,title:`主机 ${key.toUpperCase()} 的第二个对话`,createdAt:2};
    await cache.saveConversations(params.has("two") ? [conversation, second] : [conversation]); await cache.saveSelectedConversation(conversation.id);
    if (params.has("reply")) {
      const at = Date.now(), conversationId = conversation.id;
      await cache.apply({ v: 1, type: "event", conversationId, seq: 1, at, kind: "message.created", payload: {
        id: "reply", conversationId, authorId: "bot", authorType: "bot", status: "complete", createdAt: at, version: 1,
        blocks: [{ type: "card", elements: [{ type: "markdown", text: "运行状态" }, { type: "markdown", text: "示例回复" }],
          extra: { nativeRun: { id: "run", version: 1, revision: 1, phase: "done", startedAt: at - 9000, updatedAt: at, endedAt: at, count: 1, completed: 1, failed: 0, truncated: false } } }],
      } });
    }
    const connection = new HubConnection({deviceId:`gui-${key}`,name:`Host ${key}`,publicKey:"fixture",hubPublicKey:key,routes:[]},cache);
    await cache.saveIdentity(connection.identity);
    connection.start = async()=>{}; connection.resume=()=>{};
    connection.state = {...connection.state,status:"online",screenAvailable:true,workspaceFilesAvailable:params.has("files"),user:{id:"owner",name:"Owner",role:"owner"},bots:[{id:"bot",name:"工作助手",online:true,engine:"codex"}]};
    if (params.has("two")) {
      // A side conversation that opens and stays waiting for its first reply; no engine is reached.
      connection.state = {...connection.state,sideAvailable:true};
      const http = connection.http.bind(connection);
      connection.http = (async (path:string, init?:RequestInit) => {
        if (!path.includes("/side")) return http(path, init);
        calls.push(`side:${init?.method ?? "GET"}`);
        if (!init?.method) return {ok:true,capability:{supported:true,concurrent:true,liveContext:false,tools:"none"}};
        return new Promise(()=>{});
      }) as typeof connection.http;
    }
    connection.screenStatus = async()=>{calls.push(`status:${key}`);return structuredClone(statuses[key]);};
    connection.screenOpen = async()=>{calls.push(`open:${key}`);throw Error("screen_connect_timeout");};
    connection.screenConfigure = async()=>{calls.push(`configure:${key}`);throw Error("unexpected_grant");};
    return connection;
  }));
  // Native window chrome from main.tsx, whose title rows are window drag handles.
  const chrome = params.has("chrome") || windows;
  if (chrome) { await import("../../src/desktop-window-chrome.css"); installDesktopWindowChrome(); }
  if (chrome) await import("../../src/desktop-shell-modern.css");
  function Fixture() { const [index,setIndex] = useState(0); const connection = connections[index]!, host = {id:`gui-${index}`,registrationId:`gui-${index}`,publicKey:connection.identity.hubPublicKey!,name:connection.identity.name,deviceId:connection.identity.deviceId,state:"ready" as const,createdAt:1};
    const workspace = <NetworkPageContext.Provider value={page => <NetworkManager page={page} entries={[{host,connection} as never]} close={()=>{}} addHost={()=>{}} manageConnections={()=>{}} onChanged={()=>{}}/>}><Workspace key={index} connection={connection} forget={async()=>{}}/></NetworkPageContext.Provider>; return <><button style={{position:"fixed",bottom:0,left:0,zIndex:999}} onClick={()=>setIndex(i=>1-i)}>Switch fixture host</button>{chrome ? <div className="host-workspace">{workspace}</div> : workspace}</>; }
  Object.assign(window,{screenEntryFixture:{calls,statuses,connections}});
  createRoot(document.getElementById("root")!).render(<Fixture/>);
}
void main();
