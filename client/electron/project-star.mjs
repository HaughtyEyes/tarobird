// A renderer may return a previously checked login. It cannot select a repository,
// executable, token, endpoint or command line.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';

const paths = process.platform === 'win32'
  ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
  : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
const run = promisify(execFile);
const query = 'query={viewer{login}repository(owner:"cloveric",name:"tarobird"){viewerHasStarred}}';
const browser = { mode: 'browser' };

function options() {
  // Use only a local gh login. Never inherit service/CI tokens or use the
  // updater's credentials. No account or token is persisted by the desktop.
  const env = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_TELEMETRY: '0', GH_PAGER: 'cat', NO_COLOR: '1' };
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { cwd: homedir(), env, windowsHide: true, timeout: 4500, maxBuffer: 32 * 1024, killSignal: 'SIGKILL' };
}

export function projectStarService({ executable = () => paths.find(path => existsSync(path)), execute = run } = {}) {
  const pending = new Map();
  async function request(confirmed) {
    try {
      const gh = executable();
      if (!gh) return browser;
      const api = (...args) => execute(gh, ['api', '--hostname', 'github.com', ...args], options());
      const { stdout } = await api('graphql', '-f', query);
      const { data, errors } = JSON.parse(stdout);
      const login = data?.viewer?.login;
      const starred = data?.repository?.viewerHasStarred;
      if (errors || typeof login !== 'string' || !/^[a-zA-Z0-9-]{1,39}$/.test(login)
          || typeof starred !== 'boolean' || (confirmed && confirmed !== login)) return browser;
      if (starred) return { mode: 'starred' };
      if (!confirmed) return { mode: 'direct', login };
      // Read the active login again on every explicit confirmation, even if
      // the account was checked seconds ago. Never toggle or unstar.
      const reply = await api('--include', '--method', 'PUT', '/user/starred/cloveric/tarobird');
      return /^HTTP\/\S+ 204\b/.test(reply.stdout) ? { mode: 'starred' } : browser;
    } catch { return browser; } // Never forward command output or headers.
  }
  return (confirmed) => {
    const key = confirmed || '';
    if (!pending.has(key)) pending.set(key, request(confirmed).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}
