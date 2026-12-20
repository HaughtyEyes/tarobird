import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { validateViewRequest } from '../contract.mjs';
import { DesktopServices } from '../desktop-services.mjs';
import { projectStarService } from '../project-star.mjs';

const viewer = (login, viewerHasStarred = false) => ({ stdout: JSON.stringify({
  data: { viewer: { login }, repository: { viewerHasStarred } },
}) });

test('only an explicit matching login can star the fixed repository, once per concurrent click', async () => {
  let login = 'test-account';
  const methods = [];
  const service = projectStarService({ executable: () => '/fixture/gh', execute: async (file, args, options) => {
    assert.equal(file, '/fixture/gh');
    assert.equal(options.env.GH_TOKEN, undefined);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.equal(options.shell, undefined);
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
    if (args[3] === 'graphql') {
      methods.push('check');
      assert.match(args[5], /^query=\{viewer\{login\}repository/);
      return viewer(login);
    }
    methods.push('add');
    assert.deepEqual(args.slice(3), ['--include', '--method', 'PUT', '/user/starred/cloveric/tarobird']);
    return { stdout: 'HTTP/2.0 204 No Content' };
  } });
  assert.deepEqual(await service(), { mode: 'direct', login });
  assert.deepEqual(methods, ['check']);
  login = 'different';
  assert.deepEqual(await service('test-account'), { mode: 'browser' });
  assert.deepEqual(methods, ['check', 'check']);
  const first = service(login);
  assert.equal(first, service(login));
  assert.deepEqual(await first, { mode: 'starred' });
  assert.deepEqual(methods, ['check', 'check', 'check', 'add']);
});

test('already starred, signed out, malformed output and failed writes never retry or leak output', async () => {
  const executable = () => 'fake';
  for (const [result, mode] of [[viewer('name', true), 'starred'], [{stdout:'oops'}, 'browser'], [viewer('x y'), 'browser']]) {
    let calls = 0;
    const service = projectStarService({ executable, execute: async () => { calls++; return result; } });
    assert.deepEqual(await service('name'), { mode });
    assert.equal(calls, 1);
  }
  assert.deepEqual(await projectStarService({ executable: () => undefined })(), { mode: 'browser' });
  let calls = 0;
  const denied = projectStarService({ executable, execute: async () => {
    if (++calls === 1) return viewer('name');
    throw new Error('private response');
  } });
  assert.deepEqual(await denied('name'), { mode: 'browser' });
  assert.equal(calls, 2);
});

test('a remote view, unfocused desktop or injected arguments cannot add a star', async () => {
  const command = 'desktop_project_star', args = { login: 'test-account' };
  assert.throws(() => validateViewRequest({ command, args }), /native_controller_required/);
  const window = Object.assign(new EventEmitter(), { isFocused: () => false, isDestroyed: () => false, webContents: { send() {} } });
  const service = new DesktopServices(window, {});
  try {
    await assert.rejects(service.request(command, { ...args, repository: 'not-allowed' }, () => true), /invalid_desktop_args/);
    await assert.rejects(service.request(command, args, () => true), /user_gesture_required/);
  } finally { service.dispose(); }
});
