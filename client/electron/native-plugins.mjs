import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { NATIVE_PLUGIN_SCHEME, PLUGIN_APPEARANCE, PLUGIN_HOST_KINDS, PLUGIN_HOST_READY, PLUGIN_HOST_REPLY, PLUGIN_HOST_REQUEST,
  PLUGIN_THEME_TOKENS, DESKTOP_EVENT, isObject, trustedSender } from './contract.mjs';
import { NativePluginStore, readNativePackage } from './native-plugin-package.mjs';
import { pickElectronCopy, resolveElectronLocale } from './locale.mjs';

const copy = {
  permissions: {
    microphone: { zh: '使用麦克风（首次使用时系统会再次询问）', en: 'Use the microphone (the system asks again on first use)', ja: 'マイクの使用（初回使用時にシステムが確認します）' },
    'system-audio': { zh: '收听其他 App 的声音（首次使用时系统会再次询问）', en: 'Listen to other apps (the system asks again on first use)', ja: '他の App の音声の取得（初回使用時にシステムが確認します）' },
    conversations: { zh: '向你选定的会话发送消息和文件，并读取相应的回复', en: 'Send messages and files to the chat you choose and read the replies', ja: '選択した会話へのメッセージとファイルの送信、返信の読み取り' },
    network: { zh: '访问网络', en: 'Use the network', ja: 'ネットワークへのアクセス' },
    'local-programs': { zh: '启动本机程序', en: 'Start programs on this computer', ja: 'このコンピュータ上のプログラムの起動' },
  },
  install: { zh: '安装「{0}」{1}？', en: 'Install “{0}” {1}?', ja: '「{0}」{1} をインストールしますか？' },
  update: { zh: '将「{0}」从 {2} 更新到 {1}？', en: 'Update “{0}” from {2} to {1}?', ja: '「{0}」を {2} から {1} にアップデートしますか？' },
  repair: { zh: '重新安装「{0}」{1}？', en: 'Reinstall “{0}” {1}?', ja: '「{0}」{1} を再インストールしますか？' },
  detail: { zh: 'TaroBird 官方签名已验证。这是本机程序插件，会在 TaroBird 内直接运行，不受网页插件的隔离限制。它可以：',
    en: 'The TaroBird signature is valid. This plugin contains a program that runs inside TaroBird, without the isolation used for web plugins. It can:',
    ja: 'TaroBird の公式署名を確認しました。このプラグインはプログラムを含み、Web プラグインの隔離なしで TaroBird 内で動作します。可能な操作：' },
  confirm: { install: { zh: '安装', en: 'Install', ja: 'インストール' }, update: { zh: '更新', en: 'Update', ja: 'アップデート' }, repair: { zh: '重新安装', en: 'Reinstall', ja: '再インストール' } },
  cancel: { zh: '取消', en: 'Cancel', ja: 'キャンセル' },
  remove: { zh: '移除「{0}」？', en: 'Remove “{0}”?', ja: '「{0}」を削除しますか？' },
  removeDetail: { zh: '插件程序会从这台电脑删除。它保存的记录和设置会保留，重新安装后可以继续使用。', en: 'The plugin program is deleted from this computer. Its saved records and settings stay and are used again after a reinstall.',
    ja: 'プラグインのプログラムをこのコンピュータから削除します。保存済みの記録と設定は残り、再インストール後に引き続き使用できます。' },
  removeButton: { zh: '移除', en: 'Remove', ja: '削除' },
  openFailed: { zh: '「{0}」无法打开', en: '“{0}” could not be opened', ja: '「{0}」を開けませんでした' },
  damaged: { zh: '插件文件已损坏或被修改，已停止运行。请重新安装插件。', en: 'The plugin files are damaged or were changed, so it was not started. Reinstall the plugin.', ja: 'プラグインのファイルが破損または変更されているため、起動しませんでした。再インストールしてください。' },
  failed: { zh: '插件启动失败，请重启 TaroBird 后重试。', en: 'The plugin failed to start. Restart TaroBird and try again.', ja: 'プラグインの起動に失敗しました。TaroBird を再起動してもう一度お試しください。' },
};
const fill = (text, ...values) => text.replace(/\{(\d)\}/g, (_, index) => values[index] ?? '');
const fail = code => ({ ok: false, code });
const REQUEST_TIMEOUT = { pick: 180_000, upload: 100_000, dispatch: 47_000 };

/** The one path from a native plugin to the App's chats. The App page performs
 * each request with its own signed-in connection; no credential, page object
 * or IPC channel is handed to the plugin. */
export class PluginConversationHost {
  #hosts = new Map(); #requests = new Map(); #last;
  constructor({ ipcMain, BrowserWindow }, owned) {
    this.electron = { ipcMain, BrowserWindow }; this.owned = owned;
    this.onReady = (event, ready) => {
      const contents = event.sender;
      if (!owned(contents) || !trustedSender(event, contents) || typeof ready !== 'boolean') return;
      if (!ready) { this.#hosts.delete(contents.id); return; }
      if (!this.#hosts.has(contents.id)) contents.once('destroyed', () => this.#hosts.delete(contents.id));
      this.#hosts.set(contents.id, event.senderFrame);
    };
    this.onReply = (event, id, response) => {
      const pending = this.#requests.get(id);
      if (!pending || event.sender !== pending.contents || event.senderFrame !== pending.frame
        || !trustedSender(event, pending.contents) || !isObject(response) || typeof response.ok !== 'boolean') return;
      pending.finish(response);
    };
    ipcMain.on(PLUGIN_HOST_READY, this.onReady);
    ipcMain.on(PLUGIN_HOST_REPLY, this.onReply);
  }
  #usable(window) {
    return !!window && !window.isDestroyed() && this.owned(window.webContents)
      && this.#hosts.get(window.webContents.id) === window.webContents.mainFrame;
  }
  window() {
    const { BrowserWindow } = this.electron, focused = BrowserWindow.getFocusedWindow();
    if (this.#usable(focused)) this.#last = focused;
    if (!this.#usable(this.#last)) this.#last = BrowserWindow.getAllWindows().find(item => this.#usable(item));
    return this.#last;
  }
  request(plugin, kind, data = {}) {
    if (!PLUGIN_HOST_KINDS.includes(kind) || !isObject(data)) return Promise.resolve(fail('invalid_operation'));
    const window = this.window();
    if (!window || window.webContents.isLoadingMainFrame()) return Promise.resolve(fail('host_unavailable'));
    const contents = window.webContents;
    if (kind === 'pick' || kind === 'open') {
      if (window.isMinimized()) window.restore();
      window.show(); window.focus();
    }
    // A lost page after dispatch may still have sent the message: never report
    // that as a clean failure the plugin could retry.
    const lost = fail(kind === 'dispatch' ? 'unknown' : 'host_unavailable');
    return new Promise(resolve => {
      const id = randomUUID(), events = ['destroyed', 'did-navigate', 'render-process-gone'];
      const retired = () => finish(lost);
      const finish = response => {
        if (!this.#requests.delete(id)) return;
        clearTimeout(timer);
        for (const name of events) contents.removeListener(name, retired);
        resolve(response);
      };
      const timer = setTimeout(() => finish(kind === 'pick' ? fail('cancelled') : lost), REQUEST_TIMEOUT[kind] ?? 8_000);
      this.#requests.set(id, { contents, frame: contents.mainFrame, finish });
      for (const name of events) contents.once(name, retired);
      try { contents.send(PLUGIN_HOST_REQUEST, { ...data, id, kind, plugin }); } catch { retired(); }
    });
  }
  dispose() {
    this.electron.ipcMain.removeListener(PLUGIN_HOST_READY, this.onReady);
    this.electron.ipcMain.removeListener(PLUGIN_HOST_REPLY, this.onReply);
    for (const pending of [...this.#requests.values()]) pending.finish(fail('host_unavailable'));
    this.#hosts.clear();
  }
}

export function pluginAppearance(value) {
  if (!isObject(value) || !isObject(value.tokens) || !['light', 'dark'].includes(value.theme)
    || typeof value.palette !== 'string' || !/^[a-z0-9-]{1,40}$/.test(value.palette)) return undefined;
  const tokens = Object.fromEntries(PLUGIN_THEME_TOKENS.flatMap(key => {
    const item = value.tokens[key];
    return typeof item === 'string' && item && item.length <= 512 ? [[key, item]] : [];
  }));
  return tokens.bg ? { theme: value.theme, palette: value.palette, tokens } : undefined;
}

/** Installs, opens and removes signed native plugins. Every decision that lets
 * code run is made here in main: the page can only name an installed plugin or
 * hand over a file the person picked. */
export class NativePlugins {
  #items = []; #damaged = new Set(); #running = new Map(); #queue = Promise.resolve(); #appearance; #quitting = false;
  constructor(electron, { root, publicKey, appVersion, platform = process.platform, arch = process.arch, owned, nodeExecutable, changed = () => {}, log = () => {},
    store = new NativePluginStore(root, { publicKey, platform, arch, appVersion }) }) {
    this.electron = electron; this.store = store; this.publicKey = publicKey; this.owned = owned; this.nodeExecutable = nodeExecutable;
    this.changed = changed; this.log = log;
    this.conversations = new PluginConversationHost(electron, owned);
    this.onAppearance = (event, value) => {
      if (!owned(event.sender) || !trustedSender(event, event.sender)) return;
      const appearance = pluginAppearance(value);
      if (!appearance) return;
      this.#appearance = appearance;
      for (const [id, { instance }] of this.#running) this.#call(id, () => instance.setAppearance?.(appearance));
    };
    electron.ipcMain.on(PLUGIN_APPEARANCE, this.onAppearance);
  }

  get supported() { return !!this.publicKey; }
  #locale() { return resolveElectronLocale({ app: this.electron.app }); }
  #text(table, ...values) { return fill(pickElectronCopy(this.#locale(), table), ...values); }
  #name(manifest) { return pickElectronCopy(this.#locale(), manifest.name); }
  #call(id, work) { try { return work(); } catch (error) { this.log(id, error); return undefined; } }
  #serial(work) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }
  async #refresh() {
    this.#items = (await this.store.list()).map(item => this.#damaged.has(item.id) ? { ...item, problem: 'native_plugin_modified' } : item);
    const plugins = this.snapshot();
    for (const window of this.electron.BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && this.owned(window.webContents)) window.webContents.send(DESKTOP_EVENT, { name: 'native-plugins', payload: plugins });
    }
    this.changed();
    return plugins;
  }

  start() { return this.#serial(() => this.#refresh()); }
  snapshot() {
    return { supported: this.supported, plugins: this.#items.map(({ id, manifest, enabled, problem }) => ({ id, enabled, ...(problem ? { problem } : {}),
      ...(manifest ? { version: manifest.version, name: manifest.name, description: manifest.description, permissions: manifest.permissions } : {}) })) };
  }
  /** Enabled plugins for the App menu. */
  menu() {
    return this.#items.filter(item => item.enabled && !item.problem).map(item => ({ label: this.#name(item.manifest), click: () => void this.openFromMenu(item.id) }));
  }

  async #confirm(window, options) {
    const { response } = await this.electron.dialog.showMessageBox(window, { type: 'question', title: 'TaroBird', noLink: true, defaultId: 1, cancelId: 0, ...options });
    return response === 1;
  }
  /** A meeting, recording or export in progress is never cut off by an update. */
  async #retire(id) {
    const running = this.#running.get(id);
    if (!running) return;
    const { instance } = running;
    if (this.#call(id, () => instance.isBusy?.())) throw new Error('native_plugin_busy');
    const ready = await Promise.resolve().then(() => instance.prepareQuit?.()).catch(error => { this.log(id, error); return undefined; });
    if (ready?.allowQuit === false) throw new Error('native_plugin_busy');
    this.#running.delete(id);
    await Promise.resolve().then(() => instance.dispose()).catch(error => this.log(id, error));
  }

  install(window, file, active = () => true) {
    return this.#serial(async () => {
      if (!this.supported) throw new Error('native_plugin_verifier_unavailable');
      const bundle = await readNativePackage(file, this.publicKey);
      const plan = await this.store.plan(bundle), { manifest } = bundle;
      if (!active()) throw new Error('native_document_retired');
      const granted = manifest.permissions.map(permission => `• ${this.#text(copy.permissions[permission])}`).join('\n');
      const accepted = await this.#confirm(window, { message: this.#text(copy[plan.action], this.#name(manifest), manifest.version, plan.from),
        detail: `${pickElectronCopy(this.#locale(), manifest.description)}\n\n${this.#text(copy.detail)}\n${granted}`,
        buttons: [this.#text(copy.cancel), this.#text(copy.confirm[plan.action])] });
      if (!accepted) return { installed: false };
      await this.#retire(manifest.id);
      await this.store.install(bundle);
      this.#damaged.delete(manifest.id);
      await this.#refresh();
      return { installed: true, id: manifest.id, action: plan.action };
    });
  }

  open(id) {
    return this.#serial(async () => {
      if (this.#quitting) throw new Error('native_plugin_quitting');
      let running = this.#running.get(id);
      if (!running) {
        const item = this.#items.find(candidate => candidate.id === id);
        if (!item) throw new Error('native_plugin_missing');
        if (!item.enabled) throw new Error('native_plugin_disabled');
        const { createPlugin, manifest, root } = await this.store.load(id);
        const dataDirectory = this.store.dataDirectory(id);
        await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
        const instance = await createPlugin(this.electron, Object.freeze({
          apiVersion: manifest.apiVersion, id, version: manifest.version, root, dataDirectory, scheme: NATIVE_PLUGIN_SCHEME, origin: `${NATIVE_PLUGIN_SCHEME}://${id}`,
          locale: this.#locale(), appearance: this.#appearance, nodeExecutable: this.nodeExecutable,
          conversations: manifest.permissions.includes('conversations') ? Object.freeze({
            request: (kind, data) => this.conversations.request({ id, name: this.#name(manifest) }, kind, data) }) : undefined,
        }));
        if (typeof instance?.open !== 'function' || typeof instance.dispose !== 'function') throw new Error('native_plugin_invalid');
        running = { instance }; this.#running.set(id, running);
      }
      await running.instance.open();
      return null;
    }).catch(async error => {
      this.log(id, error);
      const code = error?.message?.startsWith('native_plugin_') ? error.message : 'native_plugin_start_failed';
      // Show a changed file as damaged in the list, not only in this answer.
      if (code === 'native_plugin_modified') {
        this.#damaged.add(id);
        await this.#serial(() => this.#refresh()).catch(() => {});
      }
      throw new Error(code);
    });
  }
  async openFromMenu(id) {
    // The App window is the plugin's route to chats and the theme; one that was
    // closed to the tray keeps running, so nothing else is needed here.
    const item = this.#items.find(candidate => candidate.id === id);
    try { await this.open(id); } catch (error) {
      await this.electron.dialog.showMessageBox({ type: 'error', title: 'TaroBird', message: this.#text(copy.openFailed, item?.manifest ? this.#name(item.manifest) : id),
        detail: this.#text(error.message === 'native_plugin_modified' ? copy.damaged : copy.failed) });
    }
  }

  setEnabled(id, enabled) {
    return this.#serial(async () => {
      if (!enabled) await this.#retire(id);
      await this.store.setEnabled(id, enabled);
      return this.#refresh();
    });
  }

  remove(window, id, active = () => true) {
    return this.#serial(async () => {
      const item = this.#items.find(candidate => candidate.id === id);
      if (!item) throw new Error('native_plugin_missing');
      if (this.#call(id, () => this.#running.get(id)?.instance.isBusy?.())) throw new Error('native_plugin_busy');
      const accepted = await this.#confirm(window, { message: this.#text(copy.remove, item.manifest ? this.#name(item.manifest) : id),
        detail: this.#text(copy.removeDetail), buttons: [this.#text(copy.cancel), this.#text(copy.removeButton)], defaultId: 0 });
      if (!accepted || !active()) return { removed: false };
      await this.#retire(id);
      await this.store.remove(id);
      await this.#refresh();
      return { removed: true };
    });
  }

  /** Quit hooks. A plugin with unsaved work can keep the App open. */
  async prepareQuit() {
    this.#quitting = true;
    for (const [id, { instance }] of this.#running) {
      const ready = await Promise.resolve().then(() => instance.prepareQuit?.()).catch(error => { this.log(id, error); return { allowQuit: false }; });
      if (ready?.allowQuit === false) { this.cancelQuit(); return false; }
    }
    return true;
  }
  cancelQuit() {
    this.#quitting = false;
    for (const [id, { instance }] of this.#running) this.#call(id, () => instance.cancelQuit?.());
  }
  dispose() {
    this.#quitting = true;
    this.electron.ipcMain.removeListener(PLUGIN_APPEARANCE, this.onAppearance);
    for (const [id, { instance }] of this.#running) void Promise.resolve().then(() => instance.dispose()).catch(error => this.log(id, error));
    this.#running.clear();
    this.conversations.dispose();
  }
}
