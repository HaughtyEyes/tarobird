# Native desktop plugins

Most TaroBird plugins are single HTML files in a sandbox: no microphone, no
local services, no files. A plugin that needs those, such as Meeting Master,
ships as a **signed native package** and runs inside the desktop App's main
process. Sandboxed plugins and the v1 catalog are unchanged by this format.

A native plugin has the same rights as TaroBird itself. The boundary is
therefore who may publish one, not what it may do afterwards:

- Main (`client/electron/native-plugins.mjs`) accepts a package only with a
  minisign signature from the App updater key and the trusted comment
  `purpose:tarobird-native-plugin-v1`. Third-party signing is not supported.
  A build without the updater public key can install and load nothing.
- The signature covers the exact manifest; the manifest pins every file by
  path, size and SHA-256. All of it is checked at install and again before each
  load. A changed, missing or added file stops the plugin and shows as damaged.
- Main shows its own confirmation with the requested permissions. The page can
  hand over a file the person picked, but cannot approve it, pass a path or see
  one. The permission list informs the person; it is not enforced at run time.
- Older versions, a different build under an installed version, another platform
  or processor, and an App older than `minAppVersion` are refused.

## For the person

Open the Plugin Center, choose **Install from file** and pick the
`.tarobird-plugin` file. Installed native plugins appear under **Installed** with
Open, Turn off and Remove, and in the App menu under **Plugins**. No restart is
needed. A plugin that reports work in progress, such as a running meeting, must
finish before it is updated, turned off or removed. Removal deletes the program
and keeps the plugin's own records for a later install.

Native plugins are desktop only and are not listed in the online catalog. Older
Apps would reject a whole v1 catalog that contains an unknown entry type, so a
listing needs its own signed index.

## Files on disk

`<App state>/native-plugins/<id>/` holds `state.json` (the active release and
whether it is on), `releases/<version>-<manifest hash>/` with `manifest.json`,
`signature.txt` and `files/`, and `data/`, which belongs to the plugin. A new
release is staged beside the old one and becomes active when `state.json` is
replaced.

## Plugin API, version 1

`entry` is a CommonJS file exporting `createPlugin(electron, context)`, called on
first open. It returns:

| Member | Use |
| --- | --- |
| `open()` | Show or focus the plugin window. Required. |
| `dispose()` | Stop work and remove every window, IPC handler and protocol handler. Required; the next version loads in the same process. |
| `isBusy()` | True while an update, turning off or removal must wait. |
| `prepareQuit()` / `cancelQuit()` | Return `{ allowQuit: false }` to keep the App open; undo when another step cancels the quit. |
| `setAppearance(value)` | The App theme changed. |

`context` contains `apiVersion`, `id`, `version`, `root` (the read-only package
files), `dataDirectory`, `scheme` and `origin`, `locale`, `appearance`
(`theme`, `palette`, `tokens`), `nodeExecutable` (the bundled Node; the packaged
App cannot run as Node) and, with the `conversations` permission,
`conversations.request(kind, data)`.

`origin` is `tarobird-plugin://<id>`. Register its handler on the plugin's own
Electron session, not the App's.

### Chats

`client/src/plugin-conversations.ts` performs chat requests in the App page with
its signed-in connection. Every answer is `{ ok: true, result }` or
`{ ok: false, code }`.

- `pick` opens the App's chooser and returns a binding for one direct chat.
- `upload` sends files to that chat and returns attachment IDs.
- `dispatch` sends a delivery: `queue`, `summary` and `briefing` are ordinary
  messages; `steer` adds to the running turn. Code `unknown` means the message
  may have been sent. Do not resend it.
- `inspect` returns the messages, replies and receipts of the given deliveries.
- `open` shows a message in the App.

A supplement is accepted only while the Bot still works on a message the plugin
sent. The Host reports that message as `sourceMessageId` when `steer` status is
read with `turnSource=1`; clients that do not ask see the previous response.

## Build and sign a package

```sh
# 1. Describe the plugin directory. info.json holds every manifest field except
#    "format" and "files", plus an "executables" list.
node --import tsx scripts/pack-native-plugin.mjs manifest \
  --source plugin/files --info plugin/info.json --out manifest.json

# 2. Sign that exact file with the updater key.
minisign -S -s <updater key> -m manifest.json -x manifest.minisig \
  -t "purpose:tarobird-native-plugin-v1"

# 3. Verify everything and write the package.
node --import tsx scripts/pack-native-plugin.mjs pack \
  --source plugin/files --manifest manifest.json --signature manifest.minisig \
  --pubkey-file <updater public key> --out plugin.tarobird-plugin
```

The updater key file is in Tauri's base64 form. Decode it into a private
temporary file for minisign, and delete that file afterwards. `tauri signer sign`
cannot write the required trusted comment.

Build one package per platform and processor. minisign 2 creates SLH-DSA keys by
default, which the App does not accept; make a test key with `minisign -G -E`.
A development build trusts a test key passed as
`--plugin-public-key <file with the base64 public key>`; production builds refuse
that option.

macOS asks for microphone and system-audio access in TaroBird's name, because
the App starts the plugin's programs. The texts are in
`client/scripts/electron-package.mjs`.

## Code and tests

- `client/electron/native-plugin-package.mjs`: format, verification, storage.
- `client/electron/native-plugins.mjs`: confirmation, lifecycle, menu, chats.
- `client/src/NativePluginCards.tsx`, `native-plugins.ts`,
  `PluginConversationBridge.tsx`: Plugin Center and chat chooser.
- Tests: `client/electron/tests/native-plugins.test.mjs`,
  `client/e2e/native-plugins.spec.ts`, `tests/plugin-conversations.test.ts`.

The CLI has no equivalent: these plugins need the desktop App's windows and
system permissions. A headless Host is unaffected.
