import { chmod, copyFile, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliInstallPlan } from "../src/hub/cli-install-plan.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe]);
const pe = Buffer.alloc(128);
pe.write("MZ");
pe.writeUInt32LE(64, 60);
pe.writeUInt32LE(0x4550, 64);
pe.writeUInt16LE(0x8664, 68);
let temp: string;
let virtualBrew: ((file: string) => string) | undefined;
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  const map = (file: string) => virtualBrew?.(file) ?? file;
  return { ...fs,
    open: (file: string, flags: number) => fs.open(map(file), flags),
    access: (file: string, mode: number) => fs.access(map(file), mode),
    realpath: async (file: string) => {
      const resolved = await fs.realpath(map(file));
      return virtualBrew ? resolved.replace(map("/opt/homebrew"), "/opt/homebrew") : resolved;
    },
  };
});

beforeEach(async () => {
  temp = await mkdtemp(path.join(await realpath(os.tmpdir()), "cli-plan-"));
});

afterEach(async () => {
  virtualBrew = undefined;
  Object.defineProperty(process, "platform", platform);
  await rm(temp, { recursive: true, force: true });
});

async function write(file: string, content: string | Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, { mode: 0o755 });
}

async function link(file: string, target: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await symlink(target, file);
}

async function npmFixture(engine = "codex", name = "@openai/codex", entry = "bin/cli.js", version = "1.3.0") {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const env = { HOME: temp };
  const prefix = path.join(temp, ".nvm", "versions", "node", "v24.1.0");
  const node = path.join(prefix, "bin", "node");
  const modules = path.join(prefix, "lib", "node_modules");
  const npm = path.join(modules, "npm", "bin", "npm-cli.js");
  const root = path.join(modules, ...name.split("/"));
  const metadata = path.join(root, "package.json");
  const bin = path.join(root, entry);
  const launcher = path.join(prefix, "bin", engine);
  await write(node, macho);
  await write(npm, "#!/usr/bin/env node\n");
  await write(path.join(modules, "npm", "package.json"), JSON.stringify({ name: "npm", version: "11.1.0", bin: { npm: "bin/npm-cli.js" } }));
  await write(metadata, JSON.stringify({ name, version, bin: { [engine]: entry } }));
  await write(bin, "#!/usr/bin/env node\n");
  await link(launcher, bin);
  return { env, prefix, node, npm, root, metadata, bin, launcher };
}

describe.skipIf(platform.value === "win32")("npm packages bound to the selected launcher", () => {
  it("pins Codex using Node and npm from the same installation with no package scripts", async () => {
    const { env, prefix, node, npm, launcher } = await npmFixture();
    const plan = await cliInstallPlan("codex", launcher, "1.3.0", "1.3.1", env);
    expect(plan).toEqual({ file: node, kind: "npm", args: [
      npm, "install", "--global", "--prefix", prefix, "--registry", "https://registry.npmjs.org/",
      "--userconfig", ".tarobird-user-npmrc", "--globalconfig", ".tarobird-global-npmrc",
      "--strict-ssl", "--no-force", "--no-audit", "--no-fund", "--ignore-scripts", "@openai/codex@1.3.1",
    ] });
  });

  it.each(["lib", "libexec/lib"])("binds the Homebrew forwarder to Node's own %s npm, never a split or other keg", async lib => {
    const { env, prefix: original } = await npmFixture("dsh", "@deepseek-ai/dsh", "lib/bin.js", "0.2.2-rc.5");
    // Expose only the fixture through the virtual Homebrew prefix.
    const brew = "/opt/homebrew", disk = path.join(temp, "brew");
    await rename(original, disk);
    const real = (file: string) => file.replace(/^\/opt\/homebrew(?=\/|$)/, disk);
    const node = path.join(disk, "bin", "node");
    const keg = path.join(disk, "Cellar", "node@24", "24.24.0");
    const kegNode = path.join(keg, "bin", "node"), pkg = path.join(disk, "lib", "node_modules", "npm");
    const kegPkg = path.join(keg, lib, "node_modules", "npm");
    const npm = path.join(pkg, "bin", "npm-cli.js"), manifest = path.join(pkg, "package.json");
    const file = path.join(temp, ".local", "bin", "dsh");
    const selected = () => cliInstallPlan("deepseek", file, "0.2.2-rc.5", "0.3.0-rc.3", env);
    await write(file, '#!/bin/sh\nexec /opt/homebrew/bin/node /opt/homebrew/bin/dsh "$@"\n');
    await rm(path.join(disk, "bin", "dsh"));
    await link(path.join(disk, "bin", "dsh"), "../lib/node_modules/@deepseek-ai/dsh/lib/bin.js");
    await rm(node);
    await write(kegNode, macho);
    await link(node, kegNode);
    virtualBrew = real;
    await expect(selected()).resolves.toBeUndefined();
    await mkdir(path.dirname(kegPkg), { recursive: true });
    await rename(pkg, kegPkg);
    await link(pkg, kegPkg);
    const plan = await selected();
    expect(plan?.file).toBe(kegNode.replace(disk, brew));
    expect(plan?.args.slice(0, 5)).toEqual([path.join(kegPkg, "bin", "npm-cli.js").replace(disk, brew), "install", "--global", "--prefix", brew]);
    await rm(pkg);
    await mkdir(path.dirname(npm), {recursive:true});
    await copyFile(path.join(kegPkg, "package.json"), manifest);
    await copyFile(path.join(kegPkg, "bin", "npm-cli.js"), npm);
    expect((await selected())?.args[0]).toBe(plan?.args[0]);
    await write(npm, "unexpected");
    await expect(selected()).resolves.toBeUndefined();
    await rm(pkg, { recursive: true });
    await link(manifest, path.join(kegPkg, "package.json"));
    await link(npm, path.join(kegPkg, "bin", "npm-cli.js"));
    expect((await selected())?.file).toBe(plan?.file);
    const other = path.join(disk, "Cellar", "node@24", "24.23.0", lib, "node_modules", "npm");
    await write(path.join(other, "bin", "npm-cli.js"), "#!/usr/bin/env node\n");
    await rm(npm);
    await link(npm, path.join(other, "bin", "npm-cli.js"));
    await expect(selected()).resolves.toBeUndefined();
    await write(path.join(other, "package.json"), JSON.stringify({ name: "npm", version: "11.1.0", bin: { npm: "bin/npm-cli.js" } }));
    await rm(pkg, { recursive: true });
    await link(pkg, other);
    await expect(selected()).resolves.toBeUndefined();
  });

  it("only diagnoses env-based DeepSeek when npm uses the same Node", async () => {
    const { env, launcher, prefix } = await npmFixture("dsh", "@deepseek-ai/dsh", "lib/bin.js", "0.2.2-rc.5");
    const plan = (dir: string) => cliInstallPlan("deepseek", launcher, "0.2.2-rc.5", "0.3.0-rc.3", { ...env, PATH: dir });
    expect((await plan(path.join(prefix, "bin")))?.args).toContain("--engine-strict");
    await write(path.join(temp, "node"), macho);
    expect((await plan(temp))?.args).not.toContain("--engine-strict");
  });

  it("updates a pinned DeepSeek installation without executing the wrapper or falling back to global npm", async () => {
    const { env, prefix: original } = await npmFixture("dsh", "@deepseek-ai/dsh", "lib/bin.js", "0.3.0-rc.2");
    const prefix = path.join(temp, ".local", "share", "tarobird", "dsh");
    await mkdir(path.dirname(prefix), { recursive: true });
    await rename(original, prefix);
    const node = path.join(prefix, "bin", "node");
    const dsh = path.join(prefix, "bin", "dsh");
    const npm = path.join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
    await rm(dsh);
    await link(dsh, "../lib/node_modules/@deepseek-ai/dsh/lib/bin.js");
    const file = path.join(temp, ".local", "bin", "dsh");
    const plan = () => cliInstallPlan("deepseek", file, "0.3.0-rc.2", "0.3.0-rc.3", env);
    const wrapper = `#!/bin/sh\nexec "${node}" "${dsh}" "$@"\n`;
    await write(file, wrapper);
    const selected = await plan();
    expect(selected?.file).toBe(node);
    expect(selected?.args.slice(0, 5)).toEqual([npm, "install", "--global", "--prefix", prefix]);
    expect(selected?.args.at(-1)).toBe("@deepseek-ai/dsh@0.3.0-rc.3");
    expect(selected?.args).toContain("--ignore-scripts");
    expect(selected?.args).toContain("--engine-strict");
    await expect(selected!.verifyTarget!()).resolves.toBe(false);
    await chmod(file, 0o644);
    await expect(plan()).resolves.toBeUndefined();
    await chmod(file, 0o755);
    const fakeNode = path.join(prefix, "Cellar/node/26.13.1/bin/node");
    await write(fakeNode, macho);
    await rm(node);
    await link(node, fakeNode);
    await expect(plan()).resolves.toBeUndefined();
    await rm(node);
    await write(node, macho);
    for (const bad of [wrapper + "exit 0\n", wrapper.replace("exec ", ""), wrapper.replace(node, "/tmp/node"),
      wrapper.replace(dsh, dsh + ".other"), wrapper.replace('"$@"', '"$1"'), wrapper.replace(node, "$HOME/bin/node")]) {
      await write(file, bad);
      await expect(plan()).resolves.toBeUndefined();
    }
    await write(file, wrapper);
    await rm(npm);
    await expect(plan()).resolves.toBeUndefined();
    await write(npm, "#!/usr/bin/env node\n");
    const manifest = path.join(prefix, "lib/node_modules/@deepseek-ai/dsh/package.json");
    await write(manifest, JSON.stringify({name: "@deepseek-ai/dsh", version: "0.3.0-rc.3", bin: {dsh: "lib/bin.js"}}));
    await expect(selected!.verifyTarget!()).resolves.toBe(true);
    await write(file, wrapper + "exit 0\n");
    await expect(selected!.verifyTarget!()).resolves.toBe(false);
    await write(file, wrapper);
    await write(manifest, JSON.stringify({name: "@deepseek-ai/dsh", version: "0.3.0-rc.2", bin: {dsh: "lib/bin.js"}}));
    await rm(dsh);
    await link(dsh, npm);
    await expect(plan()).resolves.toBeUndefined();
  });

  it("permits Claude's official native-binary postinstall from the npm package", async () => {
    const { env, launcher } = await npmFixture("claude", "@anthropic-ai/claude-code", "bin/claude.exe");
    const plan = await cliInstallPlan("claude", launcher, "1.3.0", "1.3.1", env);
    expect(plan?.args.at(-1)).toBe("@anthropic-ai/claude-code@1.3.1");
    expect(plan?.args).not.toContain("--ignore-scripts");
  });

  it("enables the official Kimi npm postinstall only for the current CLI", async () => {
    const { env, launcher } = await npmFixture("kimi", "@moonshot-ai/kimi-code", "dist/main.mjs", "2.3.0");
    const plan = await cliInstallPlan("kimi", launcher, "2.3.0", "2.3.1", env);
    expect(plan?.args.at(-1)).toBe("@moonshot-ai/kimi-code@2.3.1");
    expect(plan?.args).not.toContain("--ignore-scripts");
    await expect(cliInstallPlan("kimi", launcher, "1.3.0", "2.3.1", env)).resolves.toBeUndefined();
  });

  it("uses the OpenCode package for its installed release series", async () => {
    const v1 = await npmFixture("opencode", "opencode-ai");
    expect((await cliInstallPlan("opencode", v1.launcher, "1.3.0", "1.3.1", v1.env))?.args.at(-1)).toBe("opencode-ai@1.3.1");
    await rm(v1.launcher);
    const v2 = await npmFixture("opencode", "@opencode/cli", "bin/opencode.exe", "2.3.0");
    expect((await cliInstallPlan("opencode", v2.launcher, "2.3.0", "2.3.1", v2.env))?.args.at(-1)).toBe("@opencode/cli@2.3.1");
  });

  it("rejects an unrelated launcher, stale metadata, unsafe paths, and untrusted version fields", async () => {
    const { env, prefix, metadata, launcher } = await npmFixture();
    const plan = (file: string, latest = "1.4.0", current = "1.3.0") => cliInstallPlan("codex", file, current, latest, env);
    const copied = path.join(temp, ".local", "bin", "codex");
    await write(copied, macho);
    await expect(plan(copied)).resolves.toBeUndefined();
    await expect(plan(launcher, "1.4.0", "1.3.1")).resolves.toBeUndefined();
    await expect(plan(launcher, "1.2.0")).resolves.toBeUndefined();
    await expect(plan(prefix + "/bin/../bin/codex")).resolves.toBeUndefined();
    await expect(plan("codex")).resolves.toBeUndefined();
    for (const invalid of ["--force", "https://example.invalid", "1.4.0;cmd", "1.4.0\n--force"]) {
      await expect(plan(launcher, invalid)).resolves.toBeUndefined();
    }
    for (const invalid of ["../bin/cli.js", "/bin/cli.js", "bin/../bin/cli.js", "bin/cli.js?next"]) {
      await write(metadata, JSON.stringify({ name: "@openai/codex", version: "1.3.0", bin: { codex: invalid } }));
      await expect(plan(launcher)).resolves.toBeUndefined();
    }
  });

  it("rejects an npm package tree or launcher redirected outside its global prefix", async () => {
    const { env, root, bin, launcher } = await npmFixture();
    const external = path.join(temp, "external", "cli.js");
    await write(external, "#!/usr/bin/env node\n");
    await rm(bin);
    await link(bin, external);
    await expect(cliInstallPlan("codex", launcher, "1.3.0", "1.3.1", env)).resolves.toBeUndefined();
    await rm(root, { recursive: true });
    await link(root, path.dirname(external));
    await expect(cliInstallPlan("codex", launcher, "1.3.0", "1.3.1", env)).resolves.toBeUndefined();
  });
});

const cmdHead = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";

async function windowsFixture() {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const programs = path.join(temp, "Program Files");
  const node = path.join(programs, "nodejs", "node.exe");
  const npm = path.join(programs, "nodejs", "node_modules", "npm", "bin", "npm-cli.js");
  const prefix = path.join(temp, "AppData", "Roaming", "npm");
  const env = { UserProfile: temp, ProgramFiles: programs };
  await write(node, pe);
  await write(npm, "#!/usr/bin/env node\n");
  await write(path.resolve(path.dirname(npm), "..", "package.json"), JSON.stringify({ name: "npm", version: "11.1.0", bin: "bin/npm-cli.js" }));
  return { env, node, npm, prefix };
}

describe("Windows npm CLI shims", () => {
  it("resolves the real JS entry while bypassing an npm CMD shim and rejects additional lines", async () => {
    const { env, node, npm, prefix } = await windowsFixture();
    const root = path.join(prefix, "node_modules", "@openai", "codex");
    const executable = path.join(prefix, "codex.cmd");
    await write(path.join(root, "package.json"), JSON.stringify({ name: "@openai/codex", version: "1.0.0", bin: { codex: "bin/codex.js" } }));
    await write(path.join(root, "bin", "codex.js"), "#!/usr/bin/env node\n");
    const cmd = cmdHead + [
      "", 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (",
      '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ")", "",
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join("\r\n");
    await write(executable, cmd);
    const plan = await cliInstallPlan("codex", executable, "1.0.0", "1.0.1", env);
    expect(plan).toMatchObject({ file: node, kind: "npm" });
    expect(plan?.args.slice(0, 5)).toEqual([npm, "install", "--global", "--prefix", prefix]);
    expect(plan?.args.at(-1)).toBe("@openai/codex@1.0.1");
    await expect(cliInstallPlan("codex", executable, "1.0.0", "1.0.1", { UserProfile: temp, PATH: path.dirname(node) })).resolves.toBeUndefined();
    await write(executable, "rem custom wrapper\r\n" + cmd);
    await expect(cliInstallPlan("codex", executable, "1.0.0", "1.0.1", env)).resolves.toBeUndefined();
  });

  it("accepts both npm Node PowerShell templates but refuses any changed commands", async () => {
    const { env, node, prefix } = await windowsFixture();
    const root = path.join(prefix, "node_modules", "@openai", "codex");
    const executable = path.join(prefix, "codex.ps1");
    await write(path.join(root, "package.json"), JSON.stringify({ name: "@openai/codex", version: "1.0.0", bin: { codex: "bin/codex.js" } }));
    await write(path.join(root, "bin", "codex.js"), "#!/usr/bin/env node\n");
    const ps = [
      "#!/usr/bin/env pwsh", "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
      '$exe=""', 'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
      "# Fix case when both the Windows and Linux builds of Node",
      "# are installed in the same directory", '$exe=".exe"', "}", "$ret=0",
      'if (Test-Path "$basedir/node$exe") {', "  # Support pipeline input", "  if ($MyInvocation.ExpectingInput) {",
      '    $input | & "$basedir/node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
      '  } else {', '    & "$basedir/node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
      "  }", "  $ret=$LASTEXITCODE", "} else {", "  # Support pipeline input", "  if ($MyInvocation.ExpectingInput) {",
      '    $input | & "node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
      '  } else {', '    & "node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
      "  }", "  $ret=$LASTEXITCODE", "}", "exit $ret",
    ].join("\r\n");
    const plan = () => cliInstallPlan("codex", executable, "1.0.0", "1.0.1", env);
    const second = "} else {\r\n  # Support pipeline input";
    for (const template of [ps, ps.replace(second, "} else {")]) {
      await write(executable, template);
      await expect(plan()).resolves.toMatchObject({ file: node, kind: "npm" });
    }
    for (const changed of [ps.replace(second, "} else {\r\n  Write-Host custom"), ps.replace("codex.js", "other.js")]) {
      await write(executable, changed);
      await expect(plan()).resolves.toBeUndefined();
    }
  });

  it("recognizes npm-generated binary CMD and PowerShell launchers", async () => {
    const { env, node, prefix } = await windowsFixture();
    const root = path.join(prefix, "node_modules", "@anthropic-ai", "claude-code");
    const cmd = path.join(prefix, "claude.cmd");
    const ps = path.join(prefix, "claude.ps1");
    await write(path.join(root, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "2.1.0", bin: { claude: "bin/claude.exe" } }));
    await write(path.join(root, "bin", "claude.exe"), pe);
    await write(cmd, cmdHead + '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"  %*\r\n');
    await write(ps, [
      "#!/usr/bin/env pwsh", "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
      '$exe=""', 'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
      "# Fix case when both the Windows and Linux builds of Node",
      "# are installed in the same directory", '$exe=".exe"', "}", "# Support pipeline input",
      "if ($MyInvocation.ExpectingInput) {",
      '  $input | & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"  $args',
      "} else {", '  & "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"  $args', "}",
      "exit $LASTEXITCODE",
    ].join("\n"));
    for (const launcher of [cmd, ps]) {
      const plan = await cliInstallPlan("claude", launcher, "2.1.0", "2.1.1", env);
      expect(plan).toMatchObject({ file: node, kind: "npm" });
      expect(plan?.args.at(-1)).toBe("@anthropic-ai/claude-code@2.1.1");
    }
    await write(cmd, cmdHead + '"%dp0%\\node_modules\\@other\\claude.exe"  %*\r\n');
    await expect(cliInstallPlan("claude", cmd, "2.1.0", "2.1.1", env)).resolves.toBeUndefined();
  });
});

describe("official native installations", () => {
  it.skipIf(platform.value === "win32")("plans native updates only under the supplier's default installation paths", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const fixtures = [
      ["antigravity", ".local/bin/agy", ["update"]],
      ["kimi", ".kimi-code/bin/kimi", ["upgrade", "--yes"]],
      ["omp", ".local/bin/omp", ["update"]],
      ["opencode", ".opencode/bin/opencode", ["upgrade", "2.3.1", "--method", "curl"]],
    ] as const;
    for (const [engine, relative, args] of fixtures) {
      const executable = path.join(temp, relative);
      await write(executable, macho);
      await expect(cliInstallPlan(engine, executable, "2.3.0", "2.3.1", { HOME: temp })).resolves.toEqual({ file: executable, kind: "native", args });
    }
    const launcher = path.join(temp, ".local", "bin", "claude");
    const real = path.join(temp, ".local", "share", "claude", "versions", "2.3.0");
    await write(real, macho);
    await link(launcher, real);
    await expect(cliInstallPlan("claude", launcher, "2.3.0", "2.3.1", { HOME: temp })).resolves.toEqual({ file: launcher, kind: "native", args: ["update"] });
    await expect(cliInstallPlan("claude", launcher, "2.2.0", "2.3.1", { HOME: temp })).resolves.toBeUndefined();
  });

  it("recognizes Windows native layouts and declines unknown targets, scripts and legacy Kimi", async () => {
    const { env } = await windowsFixture();
    const agy = path.join(temp, "AppData", "Local", "agy", "bin", "agy.exe");
    const kimi = path.join(temp, ".kimi-code", "bin", "kimi.exe");
    const custom = path.join(temp, "external", "agy.exe");
    await write(agy, pe);
    await write(kimi, pe);
    await write(custom, pe);
    await expect(cliInstallPlan("antigravity", agy, "1.5.0", "1.5.1", env)).resolves.toEqual({ file: agy, kind: "native", args: ["update"] });
    await expect(cliInstallPlan("kimi", kimi, "2.1.0", "2.1.1", env)).resolves.toEqual({ file: kimi, kind: "native", args: ["upgrade", "--yes"] });
    await expect(cliInstallPlan("kimi", kimi, "1.5.0", "1.5.1", env)).resolves.toBeUndefined();
    await expect(cliInstallPlan("antigravity", custom, "1.5.0", "1.5.1", env)).resolves.toBeUndefined();
    await write(agy, "MZ");
    await expect(cliInstallPlan("antigravity", agy, "1.5.0", "1.5.1", env)).resolves.toBeUndefined();
  });
});

describe.skipIf(platform.value === "win32")("managed macOS self-updaters", () => {
  it("binds standalone Codex to the active package, architecture and manifest", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const launcher = path.join(temp, ".local", "bin", "codex");
    const root = path.join(temp, ".codex", "packages", "standalone");
    const target = process.arch === "arm64" ? "x86_64-apple-darwin" : "aarch64-apple-darwin";
    const pkg = { layoutVersion: 1, variant: "codex", version: "0.177.3", target, entrypoint: "bin/codex" };
    const release = path.join(root, "releases", pkg.version + "-" + target);
    const manifest = path.join(release, "codex-package.json");
    await write(path.join(release, "bin", "codex"), macho);
    await link(path.join(root, "current"), release);
    await link(launcher, path.join(root, "current", "bin", "codex"));
    const plan = () => cliInstallPlan("codex", launcher, pkg.version, "0.177.4", { HOME: temp });
    await expect(plan()).resolves.toBeUndefined();
    await write(manifest, JSON.stringify(pkg));
    await expect(plan()).resolves.toEqual({ file: launcher, kind: "native", args: ["update"] });
    for (const invalid of [{ version: "0.177.2" }, { variant: "server" }, { target: "wrong" }, { entrypoint: "bin/other" }, { layoutVersion: 2 }]) {
      await write(manifest, JSON.stringify({ ...pkg, ...invalid }));
      await expect(plan()).resolves.toBeUndefined();
    }
    await write(manifest, JSON.stringify(pkg));
    await rm(launcher);
    await link(launcher, path.join(release, "bin", "codex"));
    await expect(plan()).resolves.toBeUndefined();
  });

  it("recognizes Claude's managed bundle through both links but leaves custom launchers alone", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const launcher = path.join(temp, ".local", "bin", "claude");
    const pinned = path.join(temp, ".local", "share", "claude", "versions", "2.1.345");
    const bundle = "bundles/2.1.345@0123456789ab.01234567/claude.app/Contents/MacOS/claude";
    const real = path.join(path.dirname(pinned), bundle);
    await write(real, macho);
    await link(pinned, bundle);
    await link(launcher, pinned);
    const plan = () => cliInstallPlan("claude", launcher, "2.1.345", "2.1.346", { HOME: temp });
    await expect(plan()).resolves.toEqual({ file: launcher, kind: "native", args: ["update"] });
    await expect(cliInstallPlan("claude", launcher, "2.1.344", "2.1.346", { HOME: temp })).resolves.toBeUndefined();
    await rm(launcher);
    await link(launcher, real);
    await expect(plan()).resolves.toBeUndefined();
  });

  it("declines a native path containing a PATH separator", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const home = path.join(temp, "first:second");
    const omp = path.join(home, ".local", "bin", "omp");
    await write(omp, macho);
    await expect(cliInstallPlan("omp", omp, "19.5.1", "19.6.0", { HOME: home })).resolves.toBeUndefined();
  });

  it("limits npm 12 install scripts to the exact packages that require them", async () => {
    for (const [engine, name, entry] of [
      ["claude", "@anthropic-ai/claude-code", "bin/claude.exe"],
      ["kimi", "@moonshot-ai/kimi-code", "dist/main.mjs"],
      ["opencode", "@opencode/cli", "bin/opencode.exe"],
      ["pi", "@earendil-works/pi-coding-agent", "dist/cli.js"],
    ] as const) {
      const { npm, env, launcher } = await npmFixture(engine, name, entry, "2.3.0");
      await write(path.resolve(npm, "../../package.json"), JSON.stringify({ name: "npm", version: "12.0.0", bin: "bin/npm-cli.js" }));
      const plan = await cliInstallPlan(engine, launcher, "2.3.0", "2.3.1", env);
      expect(plan?.args.slice(-2)).toEqual([engine === "pi" ? "--ignore-scripts" : "--allow-scripts=" + name + "@2.3.1", name + "@2.3.1"]);
    }
  });
});
