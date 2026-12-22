import { expect, test, type Locator } from '@playwright/test';
import { agyAcpFixture } from './fixtures/agy-acp.js';
import { sendChoiceFixture } from './fixtures/claude-send-choice.js';
import { codexSendChoiceFixture } from './fixtures/codex-send-choice.js';
import { selectConversation } from './fixtures/mobile.js';
import { preparePairing } from './fixtures/pairing-invite.js';
import { piSendChoiceFixture } from './fixtures/pi-send-choice.js';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

async function measure(wrap: Locator) {
  return wrap.evaluate(root => {
    const composer = root.querySelector('.composer')!.getBoundingClientRect();
    const get = (selector: string) => {
      const node = root.querySelector(selector)!;
      const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const capsule = getComputedStyle(node, '::before');
      const insetTop = parseFloat(capsule.top), insetBottom = parseFloat(capsule.bottom);
      return {
        left, right, top, bottom, width, height,
        appearance: {
          fontSize: style.fontSize,
          fontWeight: style.fontWeight,
          color: style.color,
          radius: style.borderRadius,
          capsuleRadius: capsule.borderRadius,
          capsuleBackground: capsule.backgroundColor,
          capsuleBorder: capsule.borderTopColor,
          capsuleShadow: capsule.boxShadow,
          capsuleOpacity: capsule.opacity,
        },
        capsuleHeight: height - insetTop - insetBottom,
        capsuleBottom: bottom - insetBottom,
      };
    };
    const choice = get('.claude-send-choice');
    const track = get('.claude-send-choice fieldset');
    const current = get('.claude-send-choice [data-mode=current]');
    const next = get('.claude-send-choice [data-mode=next]');
    const help = get('.send-choice-help');
    const queue = root.querySelector('.prompt-queue-trigger') ? get('.prompt-queue-trigger') : undefined;
    return {
      anchor: {
        rightInset: Math.round(composer.right - choice.right),
        gapAboveField: Math.round(composer.top - track.capsuleBottom),
      },
      position: { right: choice.right, bottom: choice.bottom, width: choice.width, height: choice.height },
      targets: [current, next, help].map(control => [Math.round(control.width), control.height]),
      capsuleHeight: track.capsuleHeight,
      appearance: [track, current, next, help].map(control => control.appearance),
      queue: queue && {
        height: queue.height,
        capsuleHeight: queue.capsuleHeight,
        appearance: queue.appearance,
        overlap: queue.right - choice.left,
        bottomDifference: queue.bottom - choice.bottom,
      },
      overflow: root.scrollWidth - root.clientWidth,
    };
  });
}

for (const width of [1360, 900]) {
  test(`desktop send choice matches Codex across active engines at ${width}px`, async ({ browser }) => {
    const engines = [
      { name: 'Codex', start: () => codexSendChoiceFixture() },
      { name: 'Claude', start: () => sendChoiceFixture() },
      { name: 'Antigravity ACP', start: () => agyAcpFixture() },
      { name: 'Pi', start: () => piSendChoiceFixture() },
    ];
    let reference: { light: Awaited<ReturnType<typeof measure>>; dark: Awaited<ReturnType<typeof measure>> } | undefined;
    for (const { name, start } of engines) await test.step(name, async () => {
      const fixture = await start();
      const context = await browser.newContext({
        viewport: { width, height: 900 }, locale: 'zh-CN',
        serviceWorkers: 'block', reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      try {
        await page.goto(fixture.hub.url);
        await preparePairing(page, fixture.hub);
        await page.getByRole('button', { name: '配对此设备', exact: true }).click();
        const code = page.getByLabel('配对码', { exact: true });
        await fixture.hub.auth.approve(await code.innerText(), 'local-owner');
        await code.waitFor({ state: 'hidden' });
        await selectConversation(page, fixture.chats[0]!.title);

        const wrap = page.locator('.host-workspace:not([hidden]) .composer-wrap');
        const input = wrap.getByRole('textbox', { name: '消息', exact: true });
        const send = wrap.getByRole('button', { name: '发送消息', exact: true });
        const modes = wrap.getByRole('radiogroup', { name: '发送方式', exact: true });
        const current = modes.getByRole('radio', { name: '补充', exact: true });
        const next = modes.getByRole('radio', { name: '排队', exact: true });
        const help = wrap.getByRole('button', { name: '说明发送方式', exact: true });
        const pending = wrap.getByRole('button', { name: '管理待执行消息，共 1 条', exact: true });
        const theme = (value: 'light' | 'dark') => page.evaluate(async value => {
          document.documentElement.dataset.theme = value;
          // Colors fade between themes. Compare the settled ones.
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await Promise.allSettled(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished));
        }, value);

        await input.fill('开始检查');
        await send.click();
        await expect(current).toBeChecked();
        await expect.poll(() => fixture.turns.length).toBe(1);
        await input.fill('下一轮检查');
        await page.mouse.move(0, 0);
        await theme('light');
        const before = await measure(wrap);
        expect(before.anchor).toEqual({ rightInset: 0, gapAboveField: 8 });
        expect(before.capsuleHeight).toBe(28);
        expect(before.targets).toEqual([[48, 32], [48, 32], [32, 32]]);
        expect(before.appearance[0]!.capsuleRadius).toBe('999px');
        expect(before.appearance[1]!.capsuleOpacity).toBe('1');
        expect(before.appearance[2]!.capsuleOpacity).toBe('0');

        await next.click();
        await expect(next).toBeChecked();
        await expect(input).toBeFocused();
        await expect(input).toHaveValue('下一轮检查');
        await expect(pending).toHaveCount(0);
        await page.mouse.move(0, 0);
        const switched = await measure(wrap);
        expect(switched.position).toEqual(before.position);
        expect(switched.anchor).toEqual(before.anchor);
        expect(switched.appearance[1]!.capsuleOpacity).toBe('0');
        expect(switched.appearance[2]!.capsuleOpacity).toBe('1');

        await input.press('Enter');
        await expect(input).toHaveValue('');
        await expect(pending).toBeVisible();
        const light = await measure(wrap);
        expect(light.position).toEqual(before.position);
        expect(light.anchor).toEqual(before.anchor);
        expect(light.queue).toMatchObject({ height: 32, capsuleHeight: 28, bottomDifference: 0 });
        expect(light.queue!.overlap).toBeLessThanOrEqual(0);
        expect(light.overflow).toBeLessThanOrEqual(1);
        await theme('dark');
        const dark = await measure(wrap);
        expect(dark.position).toEqual(light.position);
        expect(dark.appearance[2]!.capsuleShadow).not.toBe(light.appearance[2]!.capsuleShadow);

        if (reference) {
          for (const [actual, codex] of [[light, reference.light], [dark, reference.dark]] as const) {
            expect(actual.anchor).toEqual(codex.anchor);
            expect(actual.targets).toEqual(codex.targets);
            expect(actual.appearance).toEqual(codex.appearance);
            expect(actual.queue!.appearance).toEqual(codex.queue!.appearance);
          }
        } else reference = { light, dark };

        await pending.click();
        await expect(page.getByRole('dialog', { name: '待执行消息', exact: true })).toContainText('下一轮检查');
        await page.getByRole('button', { name: '关闭待执行消息', exact: true }).click();
        await help.click();
        await expect(page.getByRole('dialog', { name: '发送方式', exact: true })).toBeVisible();
        await page.getByRole('button', { name: '关闭发送方式说明', exact: true }).click();
        await expect(help).toBeFocused();
        await expect(next).toBeChecked();
        expect(fixture.inputs).toHaveLength(0);
        expect(fixture.turns).toHaveLength(1);
      } finally {
        await context.close();
        await fixture.close();
      }
    });
  });
}
