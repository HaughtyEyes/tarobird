import { expect, it, vi } from 'vitest';
import { createMobileInboxStore } from '../src/mobile-inbox-store.js';

it('retains the latest phone scope between visible workspaces without notifying inactive ones', () => {
  const inbox = createMobileInboxStore();
  const otherDevice = createMobileInboxStore();
  const first = vi.fn(), second = vi.fn();
  const hide = inbox.subscribe(first);
  inbox.update(current => ({ ...current, filter: 'unread', query: 'sample' }));
  const state = inbox.getSnapshot();
  inbox.update(current => current);
  expect(inbox.getSnapshot()).toBe(state);
  hide();
  const scope = { botId: 'same-id', hostId: 'second-host' };
  inbox.update(current => ({ ...current, botScope: scope }));
  const unsubscribe = inbox.subscribe(second);
  expect(inbox.getSnapshot()).toEqual({ filter: 'unread', query: 'sample', botScope: scope });
  inbox.update(current => ({ ...current, recent: true, botScope: undefined }));
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  expect(otherDevice.getSnapshot()).toEqual({ filter: 'all', query: '' });
  unsubscribe();
});
