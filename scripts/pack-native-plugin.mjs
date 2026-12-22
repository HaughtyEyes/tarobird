#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { NATIVE_PLUGIN_FORMAT } from "../client/electron/contract.mjs";
import { nativePluginManifest, NATIVE_PLUGIN_PURPOSE, parseNativePackage } from "../client/electron/native-plugin-package.mjs";

const USAGE = `Usage (run with: node --import tsx scripts/pack-native-plugin.mjs ...):
  manifest --source <plugin directory> --info <plugin info.json> --out <manifest-to-sign.json>
  pack --source <plugin directory> --manifest <manifest-to-sign.json> --signature <manifest.minisig> --pubkey-file <updater.pub> --out <package.tarobird-plugin>

The info file holds every manifest field except "format" and "files". List files
that need the executable bit in its "executables" array. Sign the exact manifest
output with the updater key and the minisign trusted comment
purpose:${NATIVE_PLUGIN_PURPOSE}`;

async function listFiles(root, prefix = "") {
  const found = [];
  for (const name of (await readdir(path.join(root, prefix))).sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    const info = await lstat(path.join(root, relative));
    if (info.isDirectory()) found.push(...await listFiles(root, relative));
    else if (info.isFile()) found.push(relative);
    else throw new Error(`Only regular files can be packed: ${relative}`);
  }
  return found;
}
async function readSource(root) {
  return new Map(await Promise.all((await listFiles(root)).map(async (name) => [name, await readFile(path.join(root, name))])));
}

async function main() {
  const text = { type: "string" };
  const { values, positionals: [command, ...rest] } = parseArgs({
    allowPositionals: true,
    options: { source: text, info: text, manifest: text, signature: text, "pubkey-file": text, out: text, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return void console.log(USAGE);
  const needed = { manifest: ["source", "info", "out"], pack: ["source", "manifest", "signature", "pubkey-file", "out"] }[command];
  if (!needed || rest.length || needed.some((name) => !values[name]) || Object.keys(values).some((name) => !needed.includes(name))
    || (command === "pack" && !values.out.endsWith(".tarobird-plugin"))) throw new Error(USAGE);

  const source = await readSource(values.source);
  if (command === "manifest") {
    const { executables = [], ...info } = JSON.parse(await readFile(values.info, "utf8"));
    const missing = executables.filter((name) => !source.has(name));
    if (missing.length) throw new Error(`Executable not found in the plugin: ${missing.join(", ")}`);
    const files = [...source].map(([name, bytes]) => ({
      path: name, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length,
      ...(executables.includes(name) ? { executable: true } : {}),
    }));
    const manifest = nativePluginManifest.parse({ format: 1, ...info, files });
    await writeFile(values.out, JSON.stringify(manifest), { flag: "wx" });
    return;
  }
  const [manifestJson, signature, publicKey] = await Promise.all(["manifest", "signature", "pubkey-file"].map((name) => readFile(values[name], "utf8")));
  const listed = JSON.parse(manifestJson).files.map((file) => file.path);
  // "format" stays first: the App recognizes a native package by it.
  const output = Buffer.from(JSON.stringify({
    format: NATIVE_PLUGIN_FORMAT, schemaVersion: 1, manifestJson, signature,
    files: Object.fromEntries(listed.map((name) => [name, source.get(name)?.toString("base64") ?? ""])),
  }), "utf8");
  if (listed.length !== source.size) throw new Error("The plugin directory changed after its manifest was made.");
  const { manifest } = parseNativePackage(output, publicKey);
  await writeFile(values.out, output, { flag: "wx" });
  console.log(`${manifest.id} ${manifest.version} ${manifest.platform}/${manifest.arch} ${createHash("sha256").update(output).digest("hex")}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
