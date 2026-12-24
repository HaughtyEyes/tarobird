import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseHTML } from "linkedom";
import postcss, { type AtRule, type Rule } from "postcss";
import { expect, it } from "vitest";
import { shellParts } from "../src/shell-parts.js";

/** Splits a selector where `cut` matches outside brackets. */
function split(selector: string, cut: RegExp): string[] {
  const parts = [""]; let depth = 0;
  for (const char of selector) {
    if (char === "(" || char === "[") depth++; else if (char === ")" || char === "]") depth--;
    if (!depth && cut.test(char)) parts.push(""); else parts[parts.length - 1] += char;
  }
  return parts.map(part => part.trim()).filter(Boolean);
}
const pageWide = /(?:^|[(,\s])(?:html|body|#root|:root)(?![\w-])|\.(?:app-shell|adhd-shell|overview-shell|host-workspace|conversation-main)(?![\w-])/;

// Any :has() on one of these makes the browser restyle everything below it for
// each streamed element and each keystroke (see shell-parts.ts, modal-state.ts).
// A condition that is false on the desktop, placed before :has() in the same
// compound, keeps the rule from being asked there.
it("asks no :has() of an element that contains the conversation", () => {
  const folder = fileURLToPath(new URL("../src/", import.meta.url)), found: string[] = [];
  for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" })) if (file.endsWith(".css")) {
    postcss.parse(readFileSync(folder + file, "utf8")).walkRules((rule: Rule) => {
      if ((rule.parent as AtRule | undefined)?.name?.endsWith("keyframes")) return;
      for (const selector of split(rule.selector, /,/)) for (const compound of split(selector, /[\s>+~]/)) {
        const at = compound.indexOf(":has(");
        if (at >= 0 && pageWide.test(compound.slice(0, at)) && !/:where\([^)]*data-keyboard-open/.test(compound.slice(0, at))) found.push(`${file}: ${selector}`);
      }
    });
  }
  expect(found).toEqual([]);
});

it("names the visible parts beside a conversation", () => {
  const shell = (children: string) => parseHTML(`<html><body><div class="app-shell">${children}</div></body></html>`).document.querySelector(".app-shell")!;
  const main = '<aside class="sidebar"></aside><main class="conversation-main"><div class="conversation-details"></div></main>';
  expect(shellParts(shell(main))).toBe("");
  expect(shellParts(shell(`${main}<aside class="conversation-details"></aside>`))).toBe("pane details");
  expect(shellParts(shell(`${main}<aside class="conversation-workspace-rail"></aside>`))).toBe("pane workspace");
  expect(shellParts(shell(`${main}<aside class="workspace-files-panel conversation-side-panel" hidden></aside>`))).toBe("");
  expect(shellParts(shell(`${main}<aside class="workspace-files-panel conversation-side-panel"></aside>`))).toBe("pane files");
  expect(shellParts(shell(`${main}<aside class="side-conversation conversation-side-panel" hidden></aside>`))).toBe("side-chat");
});
