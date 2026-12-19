// Compose the README homepage pictures (headline, buttons, scenes, tiles, engines, steps) from real UI captures.
// Usage: README_SCENE_SOURCE=<dir with fonts/ and img/> node scripts/render-readme-scenes.mjs [zh|en|ja ...] [--only=<prefix>]
// The source directory holds the 1.11.6 demo captures of the homepage film (img/cap/<locale>), the preset
// avatars, engine marks and fonts; the tiles also use the captures in assets/product.
import { chromium } from '../client/node_modules/@playwright/test/index.mjs';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { readmeLocaleArgs } from './readme-appearance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = process.env.README_SCENE_SOURCE;
if (!source) throw new Error('Set README_SCENE_SOURCE to the directory with the film captures, avatars and fonts.');
const args = process.argv.slice(2), only = args.find(a => a.startsWith('--only='))?.slice(7);
const locales = readmeLocaleArgs(args.filter(a => !a.startsWith('--')));
const url = file => pathToFileURL(file).href;
const used = new Map();
const asset = file => { used.set(file, null); return url(file); };
const film = (...p) => asset(path.join(source, ...p)), product = file => asset(path.join(root, 'assets/product', file));

const face = (family, file, weight) => `@font-face{font-family:'${family}';src:url('${url(path.join(source, 'fonts', file))}');font-weight:${weight}}`;
const fonts = face('Brico', 'BricolageGrotesque-Bold.ttf', '100 900') + face('NotoSC', 'NotoSansSC-400.otf', 400) + face('NotoSC', 'NotoSansSC-700.otf', 700) + face('NotoSC', 'NotoSansSC-900.otf', 900) + face('InterX', 'Inter-600.woff2', 600);
const css = cjk => `${fonts}
*{box-sizing:border-box;margin:0;padding:0}body{background:transparent;font-family:InterX,${cjk},sans-serif;color:#1f1a16;-webkit-font-smoothing:antialiased}
.c{position:relative;overflow:hidden;border-radius:36px}.h{position:absolute;font-family:Brico,${cjk};font-weight:900;letter-spacing:-.01em;line-height:1.16}.h i{font-style:normal;color:#e8742c}.s{position:absolute;color:#7a6f65;font-weight:700;line-height:1.5}
.title{font-family:Brico,${cjk};font-weight:900}
.w{position:absolute;background:#fff;overflow:hidden;box-shadow:0 40px 90px rgba(96,62,30,.18),0 6px 18px rgba(96,62,30,.08),0 0 0 1px rgba(60,40,20,.07)}.w .b{height:34px;background:#f1eee9;display:flex;gap:9px;align-items:center;padding-left:18px}.b u{width:12px;height:12px;border-radius:9px}
.v{position:relative;overflow:hidden}.v img,.p img.i{position:absolute;max-width:none}
.p{position:absolute;background:#1d1916;box-shadow:0 40px 80px rgba(96,62,30,.28)}.p .sc{position:absolute;overflow:hidden;background:#fff}`;

const FILM_WIDTH = { 'd-12-wait': 1180, 't-30': 1360, 'h-04': 1440 };
const PEACH = 'radial-gradient(1200px 820px at 76% 52%,#fadfc8 0%,#f7ebdf 48%,#f4f1ec 100%)';
const SAGE = 'radial-gradient(1200px 820px at 62% 60%,#e3ecdb 0%,#eef1e8 50%,#f4f1ec 100%)';
const MIST = 'radial-gradient(1200px 820px at 50% 60%,#dfe9ee 0%,#edf1f1 50%,#f4f1ec 100%)';
const T = { cream: 'linear-gradient(160deg,#f8f2ea,#f1e8dc)', peach: 'linear-gradient(160deg,#fbeadb,#f6d9c1)', sage: 'linear-gradient(160deg,#eff3ea,#dde7d6)', mist: 'linear-gradient(160deg,#eef3f6,#d9e4ea)', rose: 'linear-gradient(160deg,#fbefed,#f3dcd8)', lilac: 'linear-gradient(160deg,#f3f0f8,#e2dcef)' };

const COPY = {
  zh: {
    head: '像聊天一样，指挥电脑上的 AI 智能体<i>。</i>',
    buttons: ['下载桌面版', 'App Store', 'TestFlight 公测', 'Google Play', '网页版'],
    phone: ['电脑上开始，<br>手机上接着<i>。</i>', '同一段对话，两边同步。<br>看进度、批准、回一句话，<br>都在手机上。'],
    bots: ['Bot 之间，相互通信<i>。</i>', '说一句「让 Antigravity 检查一下」，它们自己聊，<br>结果带回来。每一句，你都看得到。'],
    network: ['几台电脑，一个网络<i>。</i>', '每台电脑带着自己的 Bot 加入，全部归到同一个列表里。'],
    teamwork: ['Team work：把步骤连起来<i>。</i>', '把对话拖进画布，连好线，点一下执行，它们一步步往下传。'],
    tiles: { adhd: ['ADHD', '最多 12 个对话同屏'], overview: ['全览', '一个对话一个头像，谁在忙一眼看清'], groups: ['群组与话题', '几个 Bot 一个群，一起讨论'], superagent: ['幕僚长', '交代一个目标，它拆成工单再汇报'], workbench: ['工作台', '网页、白板、笔记，就在对话旁边'], plugins: ['插件', '从市场一键安装，各自在沙箱里运行'], screen: ['远程看屏', '在手机或另一台电脑上看 Mac 的屏幕'], workspace: ['会话工作区', '环境、任务、额度和改动的文件'] },
    steps: [['装在电脑上', '设为主机，新建一个 Bot'], ['手机扫个码', '电脑上确认 8 位配对码'], ['出门也能用', 'Tailscale 或自己的 VPS']],
  },
  en: {
    head: 'Chat with the AI agents on your computer<i>.</i>',
    buttons: ['Download for desktop', 'App Store', 'TestFlight beta', 'Google Play', 'Web version'],
    phone: ['Start at your desk.<br>Keep going on<br>your phone<i>.</i>', 'One conversation, in sync.<br>Check progress, approve,<br>or just reply.'],
    bots: ['Bots message each other<i>.</i>', 'Say “Ask Antigravity to check it.” They talk, and the<br>answer comes back. You can read every message.'],
    network: ['Several computers. One network<i>.</i>', 'Each one joins with its own Bots, and they all show up in one list.'],
    teamwork: ['Team work: link the steps<i>.</i>', 'Drag chats onto the canvas, connect them and press Run. Each step passes its result on.'],
    tiles: { adhd: ['ADHD', 'Up to 12 chats side by side'], overview: ['Overview', 'One picture per chat. See who is busy'], groups: ['Groups and topics', 'Several Bots in one discussion'], superagent: ['Superagent', 'Give it a goal. It splits the work and reports'], workbench: ['Workbench', 'Web pages, whiteboard and notes by the chat'], plugins: ['Plugins', 'One-click install, each in its own sandbox'], screen: ['Screen control', 'See your Mac from a phone or another computer'], workspace: ['Conversation workspace', 'Environment, tasks, usage and changed files'] },
    steps: [['Install on your computer', 'Make it a host and create a Bot'], ['Scan with your phone', 'Confirm the 8-digit code'], ['Use it anywhere', 'Over Tailscale or your own VPS']],
  },
  ja: {
    head: 'チャットするように、AI エージェントを動かす<i>。</i>',
    buttons: ['デスクトップ版', 'App Store', 'TestFlight ベータ', 'Google Play', 'Web 版'],
    phone: ['PC で始めて、<br>スマホで続ける<i>。</i>', '同じ会話が、どちらでも同期。<br>進み具合の確認も、承認も、<br>返信も、スマホから。'],
    bots: ['Bot 同士でメッセージ<i>。</i>', '「Antigravity に確認してもらって」と頼めば、<br>結果が戻ってきます。やり取りもすべて読めます。'],
    network: ['複数の PC を、ひとつに<i>。</i>', 'それぞれの PC が自分の Bot を連れて参加。ひとつの一覧にまとまります。'],
    teamwork: ['Team work：手順をつなぐ<i>。</i>', '会話をキャンバスに置き、線でつないで実行。結果が次の手順へ渡ります。'],
    tiles: { adhd: ['ADHD', '最大 12 の会話を並べて表示'], overview: ['全体', '会話ごとにアイコン。状態がひと目でわかる'], groups: ['グループとトピック', '複数の Bot がひとつの議論に参加'], superagent: ['Superagent', '目標を伝えると、分担して報告'], workbench: ['Workbench', 'Web、ホワイトボード、メモを会話の横に'], plugins: ['プラグイン', 'ワンクリックで導入、サンドボックスで動作'], screen: ['画面制御', 'スマホや別の PC から Mac の画面を見る'], workspace: ['会話ワークスペース', '環境、タスク、使用量、変更ファイル'] },
    steps: [['PC にインストール', 'ホストにして Bot を作成'], ['スマホでスキャン', 'PC で 8 桁のコードを確認'], ['外出先でも使える', 'Tailscale か自分の VPS で']],
  },
};

// Sizes that differ per language so every line fits its picture.
const SIZE = { zh: { phone: [74, 32], head: 68, tile: 46, step: 46, net: 74 }, en: { phone: [54, 30], head: 63, tile: 46, step: 40, net: 70 }, ja: { phone: [62, 29], head: 60, tile: 44, step: 42, net: 70 } };

const RIGHT_TILES = new Set(['overview', 'superagent', 'plugins', 'workspace']);

async function pictures(locale) {
  const c = COPY[locale], z = SIZE[locale], times = {};
  for (const n of ['main', 'b2b']) times[n] = JSON.parse(await readFile(path.join(source, 'img/cap', locale, `notes_${n}.json`), 'utf8')).time;
  const cap = n => film('img/cap', locale, `${n}.png`), av = n => film('img/av', `${n}.webp`), brand = n => film('img/brand', `${n}.svg`), phoenix = film('img/phoenix_rgba.png');
  const H = (x, y, size, text, style = '') => `<div class="h" style="left:${x}px;top:${y}px;font-size:${size}px;${style}">${text}</div>`;
  const S = (x, y, size, text) => `<div class="s" style="left:${x}px;top:${y}px;font-size:${size}px">${text}</div>`;
  // A window showing a crop [x, y, width] of a capture, in the capture's CSS pixels.
  const win = (src, capWidth, x, y, w, h, [cx, cy, cw]) => { const s = w / cw; return `<div class="w" style="left:${x}px;top:${y}px;width:${w}px;border-radius:18px"><div class="b"><u style="background:#ff5f57"></u><u style="background:#febc2e"></u><u style="background:#28c840"></u></div><div class="v" style="height:${h}px"><img src="${src}" style="left:${-cx * s}px;top:${-cy * s}px;width:${capWidth * s}px"></div></div>`; };
  const filmWin = (n, ...r) => win(cap(n), FILM_WIDTH[n], ...r), productWin = (n, capWidth, ...r) => win(product(`${n}-${locale}.png`), capWidth, ...r);
  const phone = (n, time, x, y, w) => { const s = w / 390, bar = 44 * s, h = 780 * s + bar, b = 10; return `<div class="p" style="left:${x - b}px;top:${y - b}px;width:${w + 2 * b}px;height:${h + 2 * b}px;border-radius:${52 * s + b}px"><div class="sc" style="left:${b}px;top:${b}px;width:${w}px;height:${h}px;border-radius:${52 * s}px"><div style="position:absolute;left:${w / 2 - 52 * s}px;top:${11 * s}px;width:${104 * s}px;height:${28 * s}px;border-radius:99px;background:#1d1916"></div><b style="position:absolute;left:${34 * s}px;top:${14 * s}px;font-size:${15 * s}px">${time}</b><img class="i" src="${cap(n)}" style="left:0;top:${bar}px;width:${w}px"></div></div>`; };
  const wide = (h, bg, body) => [1660, h, `<div class="c" style="width:1660px;height:${h}px;background:${bg}">${body}</div>`];
  // Two tiles share a row at 50% width each, so the 20 px gap between them is part of the pictures.
  const tile = (key, bg, body) => [830, 700, `<div class="c" style="margin-left:${RIGHT_TILES.has(key) ? 10 : 0}px;width:820px;height:700px;background:${bg};border-radius:32px">${H(48, 40, z.tile, c.tiles[key][0])}${S(50, 106, 26, c.tiles[key][1])}${body}</div>`];
  const computer = (x, name, shot, bots) => `<div style="position:absolute;left:${x}px;top:330px;width:348px"><div style="height:226px;border:9px solid #1d1916;border-radius:16px;overflow:hidden;background:#fff;position:relative;box-shadow:0 24px 50px rgba(96,62,30,.2)"><img src="${cap(shot)}" style="position:absolute;left:0;top:0;width:330px"></div>${name === 'MacBook Pro' ? '<div style="width:392px;height:16px;margin:0 -22px;border-radius:4px 4px 16px 16px;background:linear-gradient(#d8d0c6,#b9afa3)"></div><div style="height:18px"></div>' : '<div style="width:86px;height:26px;background:#d8d0c6;margin:0 auto"></div><div style="width:160px;height:8px;border-radius:6px;background:#cfc6bb;margin:0 auto"></div>'}<div style="margin:26px auto 0;width:max-content;background:#fff;border-radius:99px;padding:10px 26px;font-weight:700;font-size:25px;box-shadow:0 6px 18px rgba(96,62,30,.1)">${name}</div><div style="display:flex;justify-content:center;gap:12px;margin-top:22px">${bots.map(b => `<img src="${av(b)}" style="width:74px;height:74px">`).join('')}</div></div>`;
  const arcs = [258, 640, 1020, 1402];
  // Hides the corner of the canvas minimap that the crop would leave cut in half.
  const CLEAR = '<div style="position:absolute;left:1436px;top:900px;width:140px;height:68px;background:#fdfdfd;border-radius:0 0 18px 0"></div>';
  const head = color => [1400, 330, `<div style="width:1400px;height:330px;padding-top:10px;display:flex;flex-direction:column;align-items:center"><img src="${phoenix}" style="height:196px"><div class="title" style="font-size:${z.head}px;line-height:1.2;margin-top:30px;white-space:nowrap;color:${color}">${c.head.replace('<i>', '<span style="color:#e8742c">').replace('</i>', '</span>')}</div></div>`];
  const out = {
    [`home-title-${locale}`]: head('#1f1a16'), [`home-title-${locale}-dark`]: head('#f3ece4'),
    [`home-phone-${locale}`]: wide(930, PEACH, H(84, 78, z.phone[0], c.phone[0]) + S(88, locale === 'en' ? 290 : 268, z.phone[1], c.phone[1]) + filmWin('d-12-wait', 610, 96, 1120, 700, [0, 0, 1010]) + phone('p-12-wait', times.main, 1262, 150, 336) + `<img src="${phoenix}" style="position:absolute;left:70px;bottom:-34px;width:${locale === 'en' ? 400 : 430}px">`),
    [`home-bots-${locale}`]: wide(930, SAGE, phone('b-30-final', times.b2b, 96, 64, 384) + H(570, 84, 74, c.bots[0]) + S(574, 190, 32, c.bots[1]) + `<svg style="position:absolute;left:0;top:0" width="1660" height="930"><g fill="none" stroke="#e8742c" stroke-width="5" stroke-linecap="round" stroke-dasharray="2 14"><path d="M498 560 C 520 520 544 510 568 530"/><path d="M1288 530 C 1318 490 1350 490 1376 520"/></g></svg><div style="position:absolute;left:574px;top:336px;width:710px;border-radius:30px;overflow:hidden;box-shadow:0 40px 90px rgba(60,80,40,.22)"><img src="${cap('bc-12')}" style="display:block;width:100%"></div><div style="position:absolute;left:1344px;top:470px;width:260px;text-align:center"><img src="${av('mini-clownfish')}" style="width:200px"><div style="margin-top:20px;font-weight:700;font-size:30px;display:flex;gap:10px;justify-content:center;align-items:center"><img src="${brand('antigravity')}" style="width:34px">Antigravity</div></div>`),
    [`home-network-${locale}`]: wide(860, PEACH, H(84, 66, z.net, c.network[0]) + S(88, 170, 32, c.network[1]) + `<svg style="position:absolute;left:0;top:0" width="1660" height="860"><g fill="none" stroke="#e8742c" stroke-width="4" stroke-dasharray="3 12" stroke-linecap="round">${arcs.slice(1).map((x, i) => `<path d="M${arcs[i]} 322 C ${arcs[i] + 102} 240 ${x - 102} 240 ${x} 322"/>`).join('')}</g><g fill="#e8742c">${arcs.map(x => `<circle cx="${x}" cy="322" r="8"/>`).join('')}</g></svg>` + computer(84, 'MacBook Pro', 'n-pro', ['mini-clownfish', 'mini-octopus']) + computer(466, 'Mac mini', 'n-mac-20', ['pastel-fox', 'cream-bunny', 'pastel-chick']) + computer(846, 'Windows PC', 'n-win-20', ['peach-patch-cat', 'mini-matcha']) + computer(1228, 'Linux', 'n-lin', ['mini-bluebird', 'mini-panda'])),
    [`home-teamwork-${locale}`]: wide(1010, MIST, H(84, 70, z.net, c.teamwork[0]) + S(88, 174, 32, c.teamwork[1]) + filmWin('t-30', 84, 268, 1492, 666, [84, 247, 1190]) + CLEAR),
    [`home-tile-adhd-${locale}`]: tile('adhd', T.lilac, filmWin('h-04', 48, 190, 900, 540, [270, 36, 760])),
    [`home-tile-overview-${locale}`]: tile('overview', T.cream, productWin('overview', 1280, 48, 190, 900, 540, [316, 92, 620])),
    [`home-tile-groups-${locale}`]: tile('groups', T.rose, productWin('feature-groups', 900, 48, 190, 900, 540, [0, 0, 610])),
    [`home-tile-superagent-${locale}`]: tile('superagent', T.peach, productWin('chancellor', 1080, 48, 190, 900, 540, [244, 60, 620])),
    [`home-tile-workbench-${locale}`]: tile('workbench', T.sage, productWin('workbench-whiteboard', 1440, 48, 190, 900, 540, [345, 205, 830])),
    [`home-tile-plugins-${locale}`]: tile('plugins', T.mist, productWin('plugins', 1280, 48, 190, 900, 540, [300, 60, 620])),
    [`home-tile-screen-${locale}`]: tile('screen', T.lilac, productWin('remote-screen', 1290, 48, 190, 900, 540, [0, 0, 860])),
    [`home-tile-workspace-${locale}`]: tile('workspace', T.rose, productWin('workspace-rail', 1600, 48, 190, 900, 540, [917, 96, 470])),
    [`home-steps-${locale}`]: [1660, 330, `<div style="width:1660px;height:330px;display:flex;gap:26px">${c.steps.map(([a, b], i) => `<div style="flex:1;border-radius:32px;background:${[T.peach, T.sage, T.mist][i]};padding:44px 40px"><div style="width:66px;height:66px;border-radius:40px;background:#1f1a16;color:#fff;font-family:Brico;font-weight:800;font-size:34px;display:flex;align-items:center;justify-content:center">${i + 1}</div><div class="title" style="font-size:${z.step}px;margin-top:28px;white-space:nowrap">${a}</div><div style="color:#7a6f65;font-weight:700;font-size:27px;margin-top:12px">${b}</div></div>`).join('')}</div>`],
  };
  ['desktop', 'ios', 'testflight', 'android', 'web'].forEach((k, i) => { out[`home-button-${k}-${locale}`] = [0, 88, `<div style="display:inline-flex;height:88px;align-items:center;padding:0 44px;border-radius:50px;font-weight:700;font-size:32px;white-space:nowrap;${i ? 'background:#f4ece2;color:#1f1a16;box-shadow:inset 0 0 0 2px #e6d9c9' : 'background:#d9641c;color:#fff'}">${c.buttons[i]}</div>`]; });
  if (locale === locales[0]) out['home-engines'] = [1660, 236, `<div class="c" style="width:1660px;height:236px;background:${T.cream};display:flex;justify-content:center;align-items:center;gap:20px">${[['openai', 'Codex'], ['claude', 'Claude Code'], ['antigravity', 'Antigravity'], ['kimi', 'Kimi Code'], ['deepseek', 'DeepSeek'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['omp-color', 'oh-my-pi']].map(([i, n]) => `<div style="width:180px;height:168px;background:#fff;border-radius:26px;box-shadow:0 10px 26px rgba(96,62,30,.09);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px"><img src="${brand(i)}" style="width:62px;height:62px;object-fit:contain"><b style="font-size:24px">${n}</b></div>`).join('')}</div>`];
  return out;
}

const browser = await chromium.launch({ headless: true, ...(process.env.README_CHROMIUM ? { executablePath: process.env.README_CHROMIUM } : {}) });
const temp = await mkdtemp(path.join(tmpdir(), 'readme-scenes-')), images = [];
try {
  const jobs = [];
  for (const locale of locales) for (const [name, picture] of Object.entries(await pictures(locale))) if (!only || name.startsWith(only)) jobs.push([locale, name, picture]);
  await Promise.all([0, 1, 2, 3].map(async () => {
    const page = await browser.newPage({ viewport: { width: 1700, height: 1100 } });
    for (let job; (job = jobs.shift());) {
      const [locale, name, [width, height, body]] = job, file = path.join(temp, `${name}.html`);
      // Japanese text uses Japanese glyph forms.
      await writeFile(file, `<!doctype html><html lang="${locale === 'zh' ? 'zh-CN' : locale}"><meta charset="utf-8"><style>${css(locale === 'ja' ? '"Hiragino Sans"' : 'NotoSC')}</style><div id="picture" style="display:inline-block;${width ? `width:${width}px;` : ''}height:${height}px">${body}</div></html>`);
      await page.goto(url(file));
      const broken = await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map(i => i.decode().catch(() => {}))); return [...document.images].filter(i => !i.naturalWidth).map(i => i.src); });
      if (broken.length) throw new Error(`${name}: missing ${broken.join(', ')}`);
      const png = await page.locator('#picture').screenshot({ omitBackground: true });
      // WebP keeps the soft gradients and the transparent corners at a fraction of the PNG size.
      const webp = await page.evaluate(async src => { const i = new Image(); i.src = src; await i.decode(); const k = document.createElement('canvas'); k.width = i.naturalWidth; k.height = i.naturalHeight; k.getContext('2d').drawImage(i, 0, 0); return k.toDataURL('image/webp', 0.92); }, `data:image/png;base64,${png.toString('base64')}`);
      const bytes = Buffer.from(webp.split(',')[1], 'base64');
      await writeFile(path.join(root, 'assets/product', `${name}.webp`), bytes);
      images.push({ file: `${name}.webp`, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await page.close();
  }));
  if (!only && locales.length === 3) {
    const sources = [];
    for (const file of [...used.keys()].sort()) sources.push({ file: path.relative(file.startsWith(root) ? root : source, file), sha256: createHash('sha256').update(await readFile(file)).digest('hex') });
    await writeFile(path.join(root, 'assets/product/home-scenes.json'), `${JSON.stringify({ clientVersion: '1.11.6', source: 'Composed by scripts/render-readme-scenes.mjs from the 1.11.6 demo captures of the homepage film (disposable loopback Hubs, fictional demo data, preset avatars, no model runs) and the product captures in assets/product.', images: images.sort((a, b) => a.file.localeCompare(b.file)), sources }, null, 2)}\n`);
  }
} finally { await browser.close(); await rm(temp, { recursive: true, force: true }); }
console.log(`${images.length} pictures`);
