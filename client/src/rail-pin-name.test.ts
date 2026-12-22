import { describe, expect, it } from "vitest";
import { railPinName } from "./rail-pin-name.js";

describe("railPinName", () => {
  it.each([
    ["修输入框残留", "修输入"],
    ["审阅群组功能", "审阅"],
    ["三语翻译校对", "三语"],
    ["人工智能周报", "人工"],
    ["Windows 安装包", "Win"],
    ["TaroBird 发布", "Taro"],
    ["Claude", "Claude"],
    ["PR 审阅", "PR审阅"],
    ["My PR list", "My PR"],
    ["【周报】十二月", "周报"],
    ["🎉 发布", "发布"],
    ["v1.11.5", "v1"],
    ["  2026 规划 ", "2026"],
    ["🎉🎉🎉", "🎉🎉"],
  ])("%s → %s", (title, name) => expect(railPinName(title)).toBe(name));
});
