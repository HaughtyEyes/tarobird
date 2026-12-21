import { expect, test } from "@playwright/test";
import { createServer } from "./fixtures/vite.js";

test.use({ serviceWorkers: "block", hasTouch: true, isMobile: true, viewport: { width: 390, height: 800 } });
let server: Awaited<ReturnType<typeof createServer>>;
let url: string;
test.beforeAll(async () => {
  server = await createServer({
    optimizeDeps: { entries: ["e2e/fixtures/teamwork-canvas.tsx"] },
    server: { port: 0, host: "127.0.0.1", hmr: false },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0] + "e2e/fixtures/teamwork-canvas.html?phoneView=1&lang=zh&";
});
test.afterAll(async () => { await server.close(); });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    for (const event of ["teamwork-fixture-saved", "teamwork-fixture-send", "teamwork-inline-submit", "teamwork-fixture-patch", "teamwork-fixture-run"]) {
      window.addEventListener(event, e => {
        document.body.dataset[event.split("-").at(-1)!] =
          (document.body.dataset[event.split("-").at(-1)!] ?? "") + JSON.stringify((e as CustomEvent).detail);
      });
    }
  });
});

test("phone edits only the goal and leaves the desktop graph intact", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  await expect(page.getByText("流程仅限电脑编辑")).toBeVisible();
  await expect(page.locator(".teamwork-phone-header small")).toHaveText("2 个 Bot · 2 台主机");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  await expect(page.locator(".teamwork-port, .teamwork-topbar, .teamwork-palette, .teamwork-inspector")).toHaveCount(0);
  await page.locator(".teamwork-node").first().tap();
  await page.keyboard.press("Delete");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  const goal = page.locator(".teamwork-goal-input");
  await goal.fill("只调整本次目标");
  await goal.press("Enter");
  await expect(goal).toHaveValue("只调整本次目标\n");
  await goal.fill("只调整本次目标");
  await page.getByRole("button", { name: "返回工作流列表" }).tap();
  await page.getByRole("button", { name: "保存并离开" }).tap();
  const body = page.locator("body");
  await expect(body).toHaveAttribute("data-saved", /只调整本次目标/);
  const data = JSON.parse((await body.getAttribute("data-saved"))!);
  expect(data).toMatchObject({
    id: "tw_live_flow", draftGoal: "只调整本次目标", layoutPreset: "horizontal",
    nodes: [{ id: "node_mac_arch", x: 100, y: 180 }, { id: "node_win_build", x: 520, y: 180 }],
    edges: [{ id: "edge_live_1", maxRounds: 3 }, { id: "edge_live_back", maxRounds: 3 }],
  });
  expect(JSON.parse((await body.getAttribute("data-patch"))!)).toEqual({
    revision: expect.any(String), draftGoal: "只调整本次目标",
  });
  await expect(body).not.toHaveAttribute("data-send");
});

test("phone never substitutes the first saved workflow for a missing selection", async ({ page }) => {
  await page.goto(url + "missingWorkflow=1&seeded=1");
  await expect(page.getByText("工作流不可用，请返回列表重试。")).toBeVisible();
  await expect(page.locator(".teamwork-node")).toHaveCount(0);
  await expect(page.locator(".teamwork-command-row .is-primary:enabled")).toHaveCount(0);
});

// Each URL seeds a different Host history for the same workflow ID. Use fresh
// contexts so an unacknowledged terminal write cannot leak into another fixture.
test("phone runs saved work through both steps", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  await page.locator(".teamwork-goal-input").fill("核对方案");
  await page.getByRole("button", { name: "开始执行" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-send", /conv_arch/);
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2, { timeout: 16000 });
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_arch""conv_build"');
});

test("phone resumes only the confirmed unsent step", async ({ page }) => {
  await page.goto(url + "disconnect=unsent");
  await expect(page.locator(".teamwork-phone-zoom")).toHaveCSS("height", "0px");
  await page.locator(".teamwork-node-continue").tap();
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_build"');
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("phone retries a failed step once and keeps the completed one", async ({ page }) => {
  await page.addInitScript(() => window.addEventListener("teamwork-fixture-retry-claimed", () => {
    document.body.dataset.claims = String(Number(document.body.dataset.claims ?? 0) + 1);
  }));
  await page.goto(url + "failedRun=1&endedTurn=1");
  const failed = page.locator('.teamwork-node[data-node-id="node_win_build"]');
  await expect(failed).toHaveClass(/is-failed/);
  await expect(page.locator('.teamwork-node[data-node-id="node_mac_arch"]').getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
  const retry = failed.getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeVisible();
  expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(36);
  // Two taps in the same frame, before the button can be disabled.
  await retry.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(page.locator(".teamwork-node.is-completed")).toHaveCount(2);
  await expect(page.locator("body")).toHaveAttribute("data-claims", "1");
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_build"');
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("phone explains why a step whose last turn may still run is not retried", async ({ page }) => {
  await page.goto(url + "failedRun=1");
  await page.locator('.teamwork-node[data-node-id="node_win_build"]').getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("上一轮 Bot 回复尚未确认结束");
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
});

test("phone does not replay a delivery with an uncertain outcome", async ({ page }) => {
  await page.goto(url + "disconnect=sent");
  await expect(page.locator(".teamwork-node.is-disconnected")).toBeVisible();
  await expect(page.locator(".teamwork-node-continue")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
  await expect(page.locator(".teamwork-node.is-disconnected").getByRole("button", { name: "对话", exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
});

test("phone answers a branch question and can stop without editing a running workflow", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  await card.getByLabel("60 秒快节奏", { exact: true }).check();
  await card.getByLabel("先看成片再手动确认", { exact: true }).check();
  await card.locator('textarea[name="q0_other"]').fill("保留开场");
  await card.getByRole("button", { name: "提交并继续" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-submit", /保留开场/);
  await expect(page.locator(".teamwork-waiting-pill")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".teamwork-goal-input:enabled")).toHaveCount(0);
  await page.locator(".teamwork-command-row .is-danger").tap();
  await expect(page.locator(".teamwork-stop-note")).toBeVisible();
});

test("long phone flow pans from a node, pinches, keeps zoom and opens a step from overview", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(url + "liveRun=1&longPhone=1&theme=dark");
  const level = page.locator(".teamwork-phone-zoom__level");
  await expect(page.locator(".teamwork-node")).toHaveCount(16);
  await expect(level).toBeEnabled();
  const first = page.locator('[data-node-id="step_0"]');
  const rect = (await first.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...touchPoints: { x: number; y: number }[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const y = rect.y + rect.height / 2;
  await touch("touchStart", { x: 160, y });
  await touch("touchMove", { x: 160, y: y - 44 });
  await touch("touchEnd");
  await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(rect.y - 30);
  const increase = page.getByRole("button", { name: "放大画布" });
  await expect(increase).toHaveCount(0);
  const plane = await page.locator(".teamwork-phone-plane").boundingBox();
  const pill = await level.boundingBox();
  expect(pill!.x).toBeGreaterThan(plane!.x + plane!.width / 2);
  expect(pill!.height).toBeGreaterThanOrEqual(44);
  expect(pill!.y + pill!.height).toBeLessThanOrEqual(plane!.y + plane!.height);
  await level.tap();
  await increase.tap();
  await expect(level).toHaveText("110%");
  await page.getByRole("button", { name: "缩小画布" }).tap();
  await expect(level).toHaveText("100%");
  await page.getByRole("button", { name: "100%", exact: true }).tap();
  await expect(increase).toHaveCount(0);
  await touch("touchStart", { x: 110, y: 234 }, { x: 210, y: 234 });
  await touch("touchMove", { x: 80, y: 234 }, { x: 240, y: 234 });
  await touch("touchEnd");
  await expect(level).not.toHaveText("100%");
  await level.tap();
  await page.getByRole("button", { name: "125%", exact: true }).tap();
  await page.reload();
  await expect(level).toHaveText("125%");
  await page.locator(".teamwork-phone-zoom__overview").tap();
  const last = page.locator('[data-node-id="step_15"]');
  await expect(last).toBeInViewport({ ratio: 0.9 });
  await last.tap();
  await expect(level).toHaveText("100%");
  await page.setViewportSize({ width: 800, height: 390 });
  await expect(last).toBeInViewport();
  await expect(page.locator(".teamwork-topbar, .teamwork-port")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-saved");
});

test("an older notification cannot redirect the active phone controls to a historical run", async ({ page }) => {
  await page.goto(url + "pastNotice=1&pastGoals=active");
  await expect(page.locator(".teamwork-latest-goal-bar")).toContainText("正在执行当前跨主机发布回归任务");
  await expect(page.locator(".teamwork-command-row .is-danger")).toBeEnabled();
  await page.getByRole("button", { name: "查看历史目标" }).tap();
  await expect(page.locator(".teamwork-past-goal-item.is-current")).toContainText("正在执行当前跨主机发布回归任务");
  await expect(page.locator(".teamwork-past-goal-action")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
});

test("a phone can answer a text question without launching another conversation", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1&textReply=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  await expect(card.locator(".teamwork-focus-open-chat")).toHaveCount(0);
  await card.getByRole("textbox", { name: "回复 Codex" }).fill("暂不发布");
  await card.getByRole("button", { name: "回复并继续" }).tap();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__teamworkTextReplies"))).toEqual([
    { nodeId: "node_publish", messageId: "msg_text_ask", text: "暂不发布" },
  ]);
});

test("phone retains a draft across loss of the workflow host and branch failure", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1");
  const online = (online: boolean) => page.evaluate(online => window.dispatchEvent(
    new CustomEvent("teamwork-inline-host-online", { detail: { hostId: "host_mac", online } })), online);
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const note = card.locator('textarea[name="q0_other"]');
  await note.fill("my edit");
  await online(false);
  await expect(card).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-inline-terminate-run", {
    detail: { status: "failed", nodeId: "node_mac_arch" },
  })));
  await online(true);
  await page.getByRole("button", { name: "查看草稿" }).tap({ timeout: 5000 });
  await expect(note).toHaveValue("my edit");
  await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
  await online(false);
  await expect(card).toHaveCount(0);
  await expect(page.locator(".teamwork-focus-collapsed-bar")).toHaveCount(0);
  await online(true);
  await page.getByRole("button", { name: "查看草稿" }).tap();
  await expect(note).toHaveValue("my edit");
  await expect(page.locator("body")).not.toHaveAttribute("data-submit");
});

test("phone keeps a plain text reply during a transient disconnect", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1&textReply=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const reply = card.getByRole("textbox", { name: "回复 Codex" });
  await reply.fill("未发送的文字");
  for (const online of [false, true]) {
    await page.evaluate(online => window.dispatchEvent(new CustomEvent("teamwork-inline-host-online", {
      detail: { hostId: "host_mac", online },
    })), online);
    if (!online) await expect(card).toHaveCount(0);
  }
  await page.getByRole("button", { name: "继续作答" }).tap();
  await expect(reply).toHaveValue("未发送的文字");
  await card.getByRole("button", { name: "回复并继续" }).tap();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__teamworkTextReplies"))).toEqual([
    { nodeId: "node_publish", messageId: "msg_text_ask", text: "未发送的文字" },
  ]);
});

test("phone freezes the failed branch without replacing its draft with a sibling", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&multiWaiting=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const card = page.getByTestId("teamwork-focus-card");
  const note = card.locator('textarea[name="q1_other"]');
  await note.fill("first branch");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("teamwork-inline-terminate-run", {
    detail: { status: "failed", nodeId: "node_mac_arch", branchOnly: true },
  })));
  await expect(card.getByRole("button", { name: "提交并继续" })).toBeDisabled();
  await expect(note).toHaveValue("first branch");
  await card.getByRole("button", { name: "先收起" }).tap();
  await page.locator(".teamwork-waiting-pill").tap();
  await expect(card).toContainText("Windows 编译测试");
  await expect(page.locator("body")).not.toHaveAttribute("data-submit");
});

test("phone initially frames two parallel steps when both fit", async ({ page }) => {
  await page.goto(url + "liveRun=1&boundTitles=1");
  await expect(page.locator(".teamwork-node")).toHaveCount(2);
  await expect(page.locator(".teamwork-node").last()).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator(".teamwork-node").first()).toBeInViewport({ ratio: 0.99 });
});

test("phone overview skips nested buttons during keyboard navigation", async ({ page }) => {
  await page.goto(url + "disconnect=unsent");
  await page.locator(".teamwork-phone-zoom__overview").tap();
  const action = page.locator("[data-teamwork-phone-overview] .teamwork-node-continue");
  await expect(action).toBeVisible();
  await action.evaluate(el => el.focus());
  await expect(action).not.toBeFocused();
  const node = page.locator(".teamwork-node").filter({ has: page.locator(".teamwork-node-continue") });
  await node.press("Enter");
  await expect(page.locator("[data-teamwork-phone-overview]")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveAttribute("data-send");
  await page.locator(".teamwork-node-continue").press("Enter");
  await expect(page.locator("body")).toHaveAttribute("data-send", '"conv_build"');
});

test("phone saves only the changed question policy and desktop reopens the same setting", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  const policy = page.getByLabel("提问处理方式");
  await expect(policy).toHaveValue("auto_resolve");
  await expect(policy.locator("option")).toHaveCount(3);
  await policy.selectOption("upstream_resolve");
  await expect(page.getByRole("button", { name: "开始执行" })).toBeDisabled();
  await page.getByRole("button", { name: "保存草稿" }).tap();
  const body = page.locator("body");
  await expect(body).toHaveAttribute("data-saved", /upstream_resolve/);
  expect(JSON.parse((await body.getAttribute("data-patch"))!)).toEqual({
    revision: expect.any(String), questionPolicy: "upstream_resolve",
  });
  await page.getByRole("button", { name: "返回工作流列表" }).tap();
  await page.getByRole("button", { name: "Open desktop view" }).tap();
  await expect(policy).toHaveValue("upstream_resolve");
});

test("the next phone run uses the saved question policy", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  const policy = page.getByLabel("提问处理方式");
  await policy.selectOption("pause_branch");
  await page.getByRole("button", { name: "保存草稿" }).tap();
  await expect(page.getByRole("button", { name: "开始执行" })).toBeEnabled();
  await page.getByLabel("Team work 总任务目标").fill("核对提问策略");
  await page.getByRole("button", { name: "开始执行" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-run", /"questionPolicy":"pause_branch"/);
  await expect(policy).toBeDisabled();
});

test("phone keeps edits made while the Host confirms a policy and goal save", async ({ page }) => {
  await page.goto(url + "liveRun=1&holdPolicySave=1");
  const policy = page.getByLabel("提问处理方式");
  const goal = page.getByLabel("Team work 总任务目标");
  const save = page.getByRole("button", { name: "保存草稿" });
  const body = page.locator("body");
  await expect(goal).toHaveValue("");
  await goal.fill("首次提交的目标");
  await policy.selectOption("pause_branch");
  await save.tap();
  await expect(body).toHaveAttribute("data-patch", /首次提交的目标/);
  await goal.fill("");
  await page.evaluate(() => window.dispatchEvent(new Event("teamwork-fixture-release-save")));
  await expect(page.getByText("保存期间又有修改，请再次保存。")).toBeVisible();
  await expect(policy).toHaveValue("pause_branch");
  await expect(goal).toHaveValue("");
  await expect(save).toBeEnabled();
  await save.tap();
  await expect(body).toHaveAttribute("data-patch", /"draftGoal":null/);
  await expect(save).toHaveCount(0);
});

test("old phone Hosts display the policy and still save the goal", async ({ page }) => {
  await page.goto(url + "liveRun=1&oldDraftHost=1");
  const policy = page.getByLabel("提问处理方式");
  await expect(policy).toHaveValue("auto_resolve");
  await expect(policy).toBeDisabled();
  await expect(page.getByText("请更新主机后在手机上修改提问处理方式。")).toBeVisible();
  await page.getByLabel("Team work 总任务目标").fill("旧主机可保存总体目标");
  await page.getByRole("button", { name: "保存草稿" }).tap();
  await expect(page.locator("body")).toHaveAttribute("data-saved", /旧主机可保存总体目标/);
  await expect(page.locator("body")).not.toHaveAttribute("data-patch");
});

for (const [mode, error] of [
  ["draftConflict", "工作流已更新，请重新打开后重试。"],
  ["draftActive", "这个工作流已有任务在运行。"],
] as const) {
  test(`phone retains both edits when the Host rejects the draft (${mode})`, async ({ page }) => {
    await page.goto(url + `liveRun=1&${mode}=1`);
    const policy = page.getByLabel("提问处理方式");
    const goal = page.getByLabel("Team work 总任务目标");
    await policy.selectOption("pause_branch");
    await goal.fill("保留编辑中的目标");
    await page.getByRole("button", { name: "保存草稿" }).tap();
    await expect(page.getByText(error)).toBeVisible();
    await expect(policy).toHaveValue("pause_branch");
    await expect(goal).toHaveValue("保留编辑中的目标");
    await expect(page.locator("body")).not.toHaveAttribute("data-saved");
  });
}

for (const kind of ["goal", "answer"] as const) {
  test(`phone ${kind} editor stays within the resized native keyboard viewport`, async ({ page }) => {
    await page.goto(url + "keyboardOverlay=1&" + (kind === "goal" ? "liveRun=1&longPhone=1" : "inlineQuestions=1&showcase=1&textReply=1"));
    if (kind === "answer") await page.locator(".teamwork-waiting-pill").tap();
    const editor = kind === "goal" ? page.getByLabel("Team work 总任务目标") : page.getByTestId("teamwork-focus-card").locator("textarea");
    const zoom = page.locator(".teamwork-phone-zoom__level");
    let oldZoom: string | null | undefined;
    if (kind === "goal") {
      await zoom.tap();
      await page.getByRole("button", { name: "125%", exact: true }).tap();
      oldZoom = await zoom.getAttribute("aria-label");
    }
    const keyboard = (height: number) => page.evaluate(height => window.dispatchEvent(
      new CustomEvent("tarobot-keyboard", { detail: { height, duration: 0 } }),
    ), height);
    const text = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join("\n");
    await editor.fill(text);
    await editor.press("Control+End");
    const world = page.locator(".teamwork-canvas-world");
    const beforeKeyboard = kind === "goal" ? await world.evaluate(el => getComputedStyle(el).transform) : undefined;
    for (const height of [390, 488, 0, 390]) {
      await keyboard(height);
      await expect.poll(() => editor.evaluate((field, height) => {
        const rect = field.getBoundingClientRect();
        const box = field.closest(".teamwork-command-bar, .teamwork-focus-body")!.getBoundingClientRect();
        return Math.min(rect.bottom, box.bottom) > Math.max(rect.top, box.top) && rect.bottom <= innerHeight - height + 1;
      }, height)).toBe(true);
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue(text);
      if (height === 0 && beforeKeyboard) {
        await expect.poll(() => world.evaluate(el => getComputedStyle(el).transform)).toBe(beforeKeyboard);
      }
    }
    await editor.press("End");
    await editor.press("Enter");
    await expect(editor).toHaveValue(text + "\n");
    if (oldZoom) await expect(zoom).toHaveAttribute("aria-label", oldZoom);
    await expect(page.locator("body")).not.toHaveAttribute("data-run");
    await expect(page.locator("body")).not.toHaveAttribute("data-submit");
  });
}

test("phone workflow follows Safari pan even when innerHeight already excludes the keyboard", async ({ page }) => {
  await page.goto(url + "liveRun=1");
  const field = page.getByLabel("Team work 总任务目标");
  await field.focus();
  const shell = page.locator(".teamwork-shell.teamwork-phone");
  await page.evaluate(() => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 425 });
    Object.defineProperties(window.visualViewport!, {
      height: { configurable: true, value: 425 },
      offsetTop: { configurable: true, value: 350 },
    });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect(shell).toHaveCSS("height", "425px");
  await expect(shell).toHaveCSS("top", "350px");
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport!, "offsetTop", { configurable: true, value: 0 });
    window.visualViewport!.dispatchEvent(new Event("scroll"));
  });
  await expect(shell).toHaveCSS("top", "0px");
});

test("browser keyboard resize reveals the focused reply inside its scrollable card", async ({ page }) => {
  await page.goto(url + "inlineQuestions=1&showcase=1&textReply=1");
  await page.locator(".teamwork-waiting-pill").tap();
  const input = page.getByTestId("teamwork-focus-card").locator("textarea");
  await input.fill("reply\n".repeat(10));
  await page.setViewportSize({ width: 390, height: 362 });
  await expect(page.locator(".teamwork-phone")).toHaveCSS("height", "362px");
  await expect.poll(() => input.evaluate(field => {
    const box = field.closest(".teamwork-focus-body")!.getBoundingClientRect();
    const r = field.getBoundingClientRect();
    return r.top >= box.top && r.bottom <= box.bottom + 1 && r.bottom <= 362;
  })).toBe(true);
  await expect(input).toHaveValue("reply\n".repeat(10));
});
