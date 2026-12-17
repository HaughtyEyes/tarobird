import { describe, expect, it } from "vitest";
import { botPickerSearch, conversationBotOptions } from "../client/src/ConversationBotPicker.js";
import type { Bot } from "../client/src/connection.js";

const bots: Bot[] = [
  { id: "astra", name: "Research", engine: "codex", model: "gpt-6.3-astra", effort: "", online: 1 },
  { id: "opus", name: "Review", engine: "claude", model: "claude-opus-4.8", effort: "", online: 0 },
  { id: "default", name: "Default", engine: "kimi", model: "auto", effort: "", online: 1 },
];
const labels = new Map([["astra", "Astra [Research]"]]);

describe("desktop conversation Bot search", () => {
  const matchingIds = (query: string) => conversationBotOptions(bots, labels, botPickerSearch(query)).map(({ bot }) => bot.id);

  it("searches the displayed Bot name and model case-insensitively", () => {
    expect(matchingIds(" astRA [reSEARCH] ")).toEqual(["astra"]);
    expect(matchingIds("ClAuDe-OpUs")).toEqual(["opus"]);
    expect(matchingIds("kiMI")).toEqual(["default"]);
  });

  it("matches punctuation literally and clears whitespace-only searches", () => {
    expect(matchingIds("[")).toEqual(["astra"]);
    expect(matchingIds("4.8")).toEqual(["opus"]);
    expect(matchingIds("4*8")).toEqual([]);
    expect(matchingIds(" ")).toEqual(["astra", "opus", "default"]);
  });
});
