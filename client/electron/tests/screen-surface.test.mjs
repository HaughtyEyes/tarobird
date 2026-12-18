import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenSurfaceHost, surfaceOptions } from '../screen-surface-host.mjs';
import { surfaceReaders } from '../screen-surface-reader.mjs';
import { createCaptureCore } from '../screen-capture-core.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const hd = { display: { nativeId: '17' }, encode: { width: 2560, height: 1440 }, fps: 60, profile: { quality: 'qhd', h264Only: true } };

test('native capture uses only an exact HD display binding and leaves other routes alone', () => {
  assert.equal(surfaceOptions(hd, 'darwin').displayId, 17);
  for (const nativeId of ['0', '-1', '17.0', '4294967296', 'NaN', '']) {
    assert.equal(surfaceOptions({ ...hd, display: { nativeId } }, 'darwin'), undefined);
  }
  for (const fps of [15, 30, undefined]) assert.equal(surfaceOptions({ ...hd, fps }, 'darwin'), undefined);
  assert.equal(surfaceOptions({ ...hd, profile: { quality: 'balanced' } }, 'darwin'), undefined);
  assert.equal(surfaceOptions(hd, 'linux'), undefined);
  assert.equal(surfaceOptions(hd, 'win32'), undefined);
  const physical = { x: -2560, y: -10, ...hd.encode, monitorKey: 'first' };
  assert.equal(surfaceOptions({ ...hd, physical }, 'win32'), undefined);
  assert.deepEqual(surfaceOptions({ ...hd, physical, identify: () => 'first' }, 'win32'), { ...physical, displayId: 0, fps: 60, monitorKey: 'first' });
  for (const changes of [{ width: 3840 }, { height: 1536 }, { x: 1.5 }, { y: undefined }]) {
    assert.equal(surfaceOptions({ ...hd, physical: { ...physical, ...changes }, identify: () => 'first' }, 'win32'), undefined);
  }
});

function pipeline(platform, behavior = {}) {
  const sources = [], leases = [], failures = [], transfers = [], messages = [];
  const options = { ...hd.encode, fps: 60 };
  const frame = timestamp => ({ displayWidth: options.width, displayHeight: options.height, timestamp,
    closed: 0, close() { this.closed++; } });
  let time = 0;
  const readers = surfaceReaders(message => {
    if (behavior.holdAcceptance && message.type === 'surface-accepted') return;
    host.message(message);
  }, () => time);
  const host = new ScreenSurfaceHost({
    sessionId: 'test', options: behavior.options ?? options, identify: behavior.identify, platform, timeoutMs: behavior.timeoutMs,
    failed: () => failures.push('ended'),
    send: message => {
      messages.push(message);
      if (message.type === 'surface-bind') readers.bind(message);
      else if (message.type === 'surface-unbind') readers.unbind(message);
    },
    create(_opts, wake) {
      if (behavior.refuse) throw new Error('unavailable');
      const source = { stop() { this.stopped = true; }, wake,
        take() {
          const next = this.next;
          this.next = undefined;
          if (next === 'error') throw new Error('capture stopped');
          return next;
        },
        offer(timestamp) {
          const lease = { handle: Buffer.alloc(8), timestamp, releases: 0, release() { this.releases++; } };
          leases.push(lease);
          this.next?.release();
          this.next = lease;
          wake();
        },
      };
      sources.push(source);
      return source;
    },
    target: () => 'sandbox',
    sharedTexture: {
      importSharedTexture({ textureInfo, allReferencesReleased }) {
        if (behavior.rejectImport) throw new Error('unsupported');
        assert.deepEqual(Object.keys(textureInfo.handle), [platform === 'win32' ? 'ntHandle' : 'ioSurface']);
        return { textureInfo, allReferencesReleased, released: 0, release() { this.released++; } };
      },
      async sendSharedTexture({ frame: target, importedSharedTexture: texture }, token) {
        assert.equal(target, 'sandbox');
        transfers.push(texture);
        if (behavior.rejectTransfer) throw new Error('gpu unavailable');
        const picture = frame(texture.textureInfo.timestamp);
        if (behavior.wrongSize) picture.displayWidth++;
        texture.picture = picture;
        if (!behavior.wrongSize && transfers.length === 1) {
          for (let i = 0; i < 30; i++) {
            readers.receive(token, frame(i));
            time += 17;
          }
        }
        readers.receive(token, picture);
      },
    },
  });
  return { host, frame, readers, sources, failures, transfers, leases, messages };
}

for (const platform of ['darwin', 'win32']) {
  test(platform + ' holds the lease through GPU release and limits outstanding transfers', async () => {
    const { host, sources, leases, readers, transfers, messages } = pipeline(platform);
    host.message({ type: 'surface-probe' });
    const source = sources[0];
    source.offer(1);
    await tick();
    assert.equal(messages.at(-1).type, 'surface-switch');
    const reader = readers.claim('test', host.token);
    assert.equal((await reader.read()).value.timestamp, 1);
    for (let i = 2; i <= 5; i++) { await tick(); source.offer(i); }
    await tick();
    assert.deepEqual(transfers.map(t => t.textureInfo.timestamp), [1, 2, 3]);
    assert.deepEqual(leases.map(l => l.releases), [0, 0, 0, 1, 0]);
    assert.equal(transfers[1].picture.closed, 1);
    transfers[0].allReferencesReleased();
    await tick();
    assert.equal((await reader.read()).value.timestamp, 5);
    assert.equal(transfers[2].picture.closed, 1);
    assert.equal(transfers.every(t => t.released === 1), true);
    assert.ok(messages.every(m => !('handle' in m) && !('displayId' in m)));
    host.close();
    reader.stop();
    assert.equal(source.stopped, true);
    for (const transfer of transfers.slice(1)) transfer.allReferencesReleased();
    assert.ok(leases.every(l => l.releases === 1));
  });
}

test('a comparison interrupted by stream reset can rebind once and never accepts the retired token', async () => {
  const { host, messages, sources, readers, frame, failures } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const first = host.token;
  sources[0].offer(1);
  await tick();
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-decline', token: first, recheck: true });
  assert.equal(sources[0].stopped, true);
  assert.equal(sources.length, 2);
  assert.notEqual(host.token, first);
  const stale = frame(1);
  readers.receive(first, stale);
  assert.equal(stale.closed, 1);
  host.message({ type: 'surface-first', token: first });
  assert.equal(messages.at(-1).type, 'surface-bind');
  host.message({ type: 'surface-first', token: host.token });
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-decline', token: host.token, recheck: true });
  assert.equal(sources[1].stopped, true);
  assert.equal(sources.length, 2);
  assert.equal(host.token, undefined);
  assert.deepEqual(failures, []);
});

test('a pause between switch and acceptance can offer the resumed display again', async () => {
  const { host, messages, sources } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const token = host.token;
  sources[0].offer(1);
  await tick();
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.pause();
  host.resume();
  assert.notEqual(host.token, token);
  host.message({ type: 'surface-accepted', token });
  host.message({ type: 'surface-first', token: host.token });
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.close();
});

test('a paused display stops capture, rejects old textures and resumes on a new binding', async () => {
  const { host, sources, readers, frame, failures, transfers } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  const token = host.token;
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', token);
  host.pause();
  assert.equal(sources[0].stopped, true);
  assert.equal(transfers[0].picture.closed, 1);
  host.resume();
  assert.notEqual(host.token, token);
  const stale = frame(2);
  readers.receive(token, stale);
  assert.equal(stale.closed, 1);
  host.message({ type: 'surface-error', token });
  const next = reader.read();
  sources[1].offer(3);
  assert.equal((await next).value.timestamp, 3);
  assert.deepEqual(failures, []);
  await tick();
  sources[1].next = 'error';
  sources[1].wake();
  assert.equal(sources[1].stopped, true);
  assert.deepEqual(failures, ['ended']);
  reader.stop();
});

test('rejecting an import, transfer or mismatched texture returns the original grant without starting native', async () => {
  for (const option of ['refuse', 'rejectImport', 'rejectTransfer', 'wrongSize']) {
    const { host, failures, transfers, sources, leases } = pipeline('darwin', { [option]: true });
    host.message({ type: 'surface-probe' });
    sources[0]?.offer(1);
    await tick();
    assert.equal(host.token, undefined);
    assert.equal(failures.length, 0);
    if (sources.length) assert.equal(sources[0].stopped, true);
    transfers[0]?.allReferencesReleased();
    if (leases.length) assert.equal(leases[0].releases, 1);
    if (option === 'wrongSize') assert.equal(transfers[0].picture.closed, 1);
  }
});

test('cancelling or timing out before the first sample cannot revive a stopped source', async () => {
  for (const cancel of [true, false]) {
    const { host, sources, failures, transfers } = pipeline('darwin', { timeoutMs: 10 });
    host.message({ type: 'surface-probe' });
    if (cancel) host.close();
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(host.token, undefined);
    sources[0].wake();
    assert.equal(sources[0].stopped, true);
    assert.equal(transfers.length + failures.length, 0);
  }
});

test('the native challenger must sustain the higher rate before it can replace the active track', () => {
  for (const [step, success] of [[17, true], [22, false], [33, false], [900, false]]) {
    const messages = [];
    let time = 1;
    const readers = surfaceReaders(m => messages.push(m), () => time);
    readers.bind({ sessionId: 'a', token: 'one', ...hd.encode });
    for (let i = 0; i < 60 && messages.length < 2; i++) {
      readers.receive('one', { displayWidth: 2560, displayHeight: 1440, close() {} });
      time += step;
    }
    assert.equal(messages.at(-1).type, success ? 'surface-first' : 'surface-error');
    readers.unbind({ sessionId: 'a', token: 'one' });
    assert.throws(() => readers.claim('a', 'one'), /screen_surface_unavailable/);
  }
});
test('pausing a pending probe never starts it again on resume', () => {
  const { host, sources, failures } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  host.pause();
  host.resume();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].stopped, true);
  assert.equal(host.token, undefined);
  assert.deepEqual(failures, []);
});

test('a blocked arrival ends a stalled GPU stream while an idle desktop stays live', async () => {
  const { host, sources, failures, transfers, readers } = pipeline('darwin', { timeoutMs: 25 });
  host.message({ type: 'surface-probe' });
  for (let i = 0; i < 3; i++) { sources[0].offer(i); await tick(); }
  const reader = readers.claim('test', host.token);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(failures, []);
  sources[0].offer(4);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(failures, ['ended']);
  assert.equal(sources[0].stopped, true);
  for (const transfer of transfers) transfer.allReferencesReleased();
  reader.stop();
});

test('Windows pins the admitted monitor before probing and refuses a new occupant on resume', async () => {
  let monitor = 'first';
  const rect = { x: 0, y: 0, ...hd.encode, monitorKey: 'first' };
  const identify = () => monitor;
  const options = surfaceOptions({ ...hd, physical: rect, identify }, 'win32');
  assert.equal(options.monitorKey, 'first');
  for (const unavailable of [() => null, () => 'replacement', () => undefined, () => '', () => { throw new Error('unavailable'); }]) {
    assert.equal(surfaceOptions({ ...hd, physical: rect, identify: unavailable }, 'win32'), undefined);
  }
  const { host, sources, readers, failures, messages } = pipeline('win32', { options, identify });
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', host.token);
  host.pause();
  monitor = 'replacement';
  host.resume();
  assert.equal(sources.length, 1);
  assert.deepEqual(failures, ['ended']);
  assert.ok(messages.every(message => !('monitorKey' in message)));
  reader.stop();
});

test('a failed challenger cannot terminate Chromium while the renderer is declining the switch', async () => {
  const { host, sources, failures, messages, readers } = pipeline('darwin');
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const token = host.token;
  assert.equal(messages.at(-1).type, 'surface-switch');
  host.message({ type: 'surface-accepted', token: 'stale' });
  host.message({ type: 'surface-error', token });
  host.message({ type: 'surface-decline', token });
  assert.equal(sources[0].stopped, true);
  assert.deepEqual(failures, []);
  assert.throws(() => readers.claim('test', token), /screen_surface_unavailable/);
});

test('terminal unbind releases a claimed reader even if its acknowledgement is still in flight', async () => {
  const { host, readers, sources, failures } = pipeline('win32', { holdAcceptance: true });
  host.message({ type: 'surface-probe' });
  sources[0].offer(1);
  await tick();
  const reader = readers.claim('test', host.token);
  (await reader.read()).value.close();
  const pending = reader.read();
  host.message({ type: 'surface-error', token: host.token });
  assert.deepEqual(await pending, { done: true });
  assert.equal(reader.readyState, 'ended');
  assert.equal(sources[0].stopped, true);
  assert.deepEqual(failures, []);
});

test('a slow native warm-up must still pass one full fast sample within the existing deadline', () => {
  let time = 0;
  const messages = [];
  const readers = surfaceReaders(message => messages.push(message.type), () => time);
  readers.bind({ sessionId: 'test', token: 'probe', ...hd.encode });
  const push = () => readers.receive('probe', { displayWidth: 2560, displayHeight: 1440, close() {} });
  push();
  for (let i = 0; i < 15; i++) { time += 34; push(); }
  assert.deepEqual(messages, ['surface-bound']);
  assert.throws(() => readers.claim('test', 'probe'), /screen_surface_unavailable/);
  for (let i = 0; i < 29; i++) { time += 17; push(); }
  assert.deepEqual(messages, ['surface-bound']);
  time += 17;
  push();
  assert.deepEqual(messages, ['surface-bound', 'surface-first']);
  readers.claim('test', 'probe').stop();
});

// Main, the sandboxed readers and the real capture core joined by ordered
// queues, as their port is. ScreenCaptureHost drops surface messages while a
// session is paused; `host` here does the same.
function crossing() {
  const toMain = [], toPage = [], sources = [], ended = [], failures = [], frames = [];
  let time = 0, generation = 1, paused = false, chromium;
  const options = { ...hd.encode, fps: 60 };
  const picture = timestamp => ({ displayWidth: options.width, displayHeight: options.height, timestamp, close() {}, clone() { return picture(timestamp); } });
  const readers = surfaceReaders(message => toMain.push(message), () => time);
  const track = { readyState: 'live', contentHint: '', getSettings: () => ({ cursor: 'always', ...hd.encode }), addEventListener() {}, stop() { this.readyState = 'ended'; } };
  const core = createCaptureCore({
    send: message => { if (message.type === 'ended') ended.push(message.reason); else if (message.type === 'captured') frames.push(message); else if (message.type.startsWith('surface-')) toMain.push(message); },
    claimSurface: readers.claim, now: () => 1_000_000 + time, perf: () => time,
    getDisplayMedia: async () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    VideoEncoder: class {
      static isConfigSupported = async config => ({ supported: true, config });
      state = 'unconfigured'; encodeQueueSize = 0;
      configure() { this.state = 'configured'; } encode() {} reset() {} close() { this.state = 'closed'; }
    },
    VideoFrame: class { constructor(frame, init) { Object.assign(this, frame, init); } close() {} },
    OffscreenCanvas: class { getContext() { return { drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }; } },
    MediaStreamTrackProcessor: class { readable = { getReader: () => ({ read: () => new Promise(resolve => { chromium = resolve; }), cancel: async () => {} }) }; },
    writeScreenFrame: () => new Uint8Array(1), timers: { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} },
  });
  const host = new ScreenSurfaceHost({
    sessionId: 'test', options, platform: 'win32', failed: () => failures.push('ended'), send: message => toPage.push(message), target: () => 'sandbox',
    create(_options, wake) {
      const source = { stop() { this.stopped = true; }, take() { const next = this.next; this.next = undefined; if (next === 'error') throw new Error('stopped'); return next; },
        offer() { time += 17; this.next = { handle: Buffer.alloc(8), timestamp: time, release() {} }; wake(); } , fail() { this.next = 'error'; wake(); } };
      sources.push(source);
      return source;
    },
    sharedTexture: {
      importSharedTexture: ({ textureInfo, allReferencesReleased }) => ({ textureInfo, release: () => queueMicrotask(allReferencesReleased) }),
      sendSharedTexture: async ({ importedSharedTexture }, token) => { toPage.push({ token, frame: picture(importedSharedTexture.textureInfo.timestamp) }); },
    },
  });
  const page = async () => {
    while (toPage.length) {
      const message = toPage.shift();
      if (message.frame) readers.receive(message.token, message.frame);
      else if (message.type === 'surface-bind') readers.bind(message);
      else if (message.type === 'surface-unbind') readers.unbind(message);
      else void core.handle(message);
      await tick();
    }
  };
  const main = () => { while (toMain.length) { const message = toMain.shift(); if (!paused) host.message(message); } };
  const settle = async () => { do { await page(); main(); await tick(); } while (toPage.length || toMain.length); };
  const session = () => core.sessions.get('test');
  return { host, sources, ended, failures, toMain, toPage, page, main, settle, session, frames,
    async start() {
      await core.handle({ type: 'start', sessionId: 'test', probeSurface: true, streamGeneration: 1, geometryRevision: 1, codecs: ['h264'], encode: hd.encode, fps: 60, profile: { quality: 'qhd', h264Only: true } });
      // A slow Chromium track asks for the native comparison.
      for (let i = 0; i < 40 && !toMain.length; i++) { time += 34; chromium?.({ value: picture(time * 1000) }); await tick(); }
      assert.deepEqual(toMain.map(m => m.type), ['surface-probe']);
      await settle();
    },
    async play(count) { for (let i = 0; i < count; i++) { sources.at(-1).offer(); await settle(); } },
    /** Native frames until main has sent the offer, which the page has not read yet. */
    async offered() {
      for (let i = 0; i < 60 && !toPage.some(m => m.type === 'surface-switch'); i++) { sources.at(-1).offer(); await page(); main(); await tick(); }
      assert.ok(toPage.some(m => m.type === 'surface-switch'));
    },
    hide() { paused = true; host.pause(); toPage.push({ type: 'pause', sessionId: 'test', paused: true, streamGeneration: ++generation }); },
    show() { paused = false; toPage.push({ type: 'pause', sessionId: 'test', paused: false, streamGeneration: generation }); host.resume(); },
  };
}

for (const [name, cross] of [
  ['before the page reads the offer', async lab => { lab.hide(); await lab.settle(); lab.show(); }],
  ['with the acceptance on its way', async lab => { await lab.page(); assert.ok(lab.toMain.some(m => m.type === 'surface-accepted')); lab.hide(); lab.main(); await lab.settle(); lab.show(); }],
  ['and shown again before the acceptance arrives', async lab => { await lab.page(); lab.hide(); lab.show(); }],
  ['twice before the resumed binding answers', async lab => { await lab.page(); lab.hide(); lab.show(); lab.hide(); await lab.settle(); lab.show(); }],
  ['again after the resumed binding answered', async lab => { await lab.page(); lab.hide(); lab.main(); lab.show(); await lab.settle(); lab.hide(); await lab.settle(); lab.show(); }],
]) {
  test('a viewer hidden as native capture takes over resumes on the native source: ' + name, async () => {
    const lab = crossing();
    await lab.start();
    await lab.offered();
    await cross(lab);
    await lab.settle();
    const before = lab.frames.length;
    await lab.play(5);
    assert.deepEqual([lab.ended, lab.failures], [[], []]);
    assert.equal(lab.session()?.surface?.readyState, 'live');
    assert.equal(lab.frames.length, before + 5);
    // Takeover is complete: a capture error now ends the session, as it does without the pause.
    lab.sources.at(-1).fail();
    assert.deepEqual(lab.failures, ['ended']);
  });
}

test('a pause before the page reads the retired offer never ends the Chromium session it still uses', async () => {
  const lab = crossing();
  await lab.start();
  await lab.offered();
  // The offer is lost to the page: nothing was accepted, so the reader is not owned.
  lab.toPage.splice(lab.toPage.findIndex(m => m.type === 'surface-switch'), 1);
  lab.hide();
  await lab.settle();
  lab.show();
  await lab.settle();
  assert.equal(lab.sources.length, 2);
  for (let i = 0; i < 60 && !lab.sources[1].stopped; i++) { lab.sources[1].offer(); await lab.settle(); }
  // The page declines the new offer (its comparison ended with the pause) and keeps its own track.
  assert.equal(lab.sources[1].stopped, true);
  assert.deepEqual([lab.ended, lab.failures], [[], []]);
  assert.equal(lab.session().surface, undefined);
  assert.equal(lab.session().track.readyState, 'live');
});

test('a claimed binding is believed only after main made an offer', async () => {
  const { host, messages, sources, failures } = pipeline('win32');
  host.message({ type: 'surface-probe' });
  host.message({ type: 'surface-bound', token: host.token, claimed: true });
  const probe = pipeline('win32');
  probe.host.message({ type: 'surface-probe' });
  probe.host.message({ type: 'surface-error', token: probe.host.token });
  assert.deepEqual(probe.failures, []);
  host.message({ type: 'surface-accepted', token: host.token });
  host.message({ type: 'surface-error', token: host.token });
  assert.equal(sources[0].stopped, true);
  assert.deepEqual(failures, []);
  assert.ok(!messages.some(m => m.type === 'surface-switch'));
});
