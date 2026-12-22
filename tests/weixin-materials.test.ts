import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COPIED_NAME_CHARS, copiesMaterial, grantFolder, listMaterials, MATERIAL_FILE_BYTES, readMaterial, resultFileName, saveResult, WEIXIN_RESULTS_DIR } from "../src/hub/weixin/materials.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function place() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tarobird-materials-"))); roots.push(root);
  const home = path.join(root, "home"), hostDir = path.join(home, "AppState", "host"), folder = path.join(home, "工作 资料");
  await mkdir(hostDir, { recursive: true }); await mkdir(folder);
  // Temporary folders are themselves system folders on some platforms.
  const options = { hostDir, home, platform: "win32" as const, env: {} };
  return { root, home, hostDir, folder, options, grant: () => grantFolder(folder, options) };
}

describe("choosing the folder", () => {
  it("accepts an ordinary folder and refuses broad or private ones", async () => {
    const p = await place();
    expect(await p.grant()).toMatchObject({ path: p.folder });
    const drive = path.parse(p.root).root;
    // The drive exists already, and Windows does not let anybody create it.
    await expect(grantFolder(drive, p.options)).rejects.toMatchObject({ code: "folder_not_allowed" });
    const refused = [p.root, p.home, path.join(p.home, "AppState"), p.hostDir, path.join(p.hostDir, "bots"), path.join(p.home, ".ssh"), path.join(p.home, "项目", ".git"),
      path.join(p.home, "Library", "Application Support"), path.join(p.home, "AppData", "Roaming"), path.join(p.folder, WEIXIN_RESULTS_DIR)];
    for (const folder of refused) {
      await mkdir(folder, { recursive: true });
      await expect(grantFolder(folder, p.options), folder).rejects.toMatchObject({ code: "folder_not_allowed" });
    }
    const cloud = path.join(p.home, "Library", "Mobile Documents", "文稿"); await mkdir(cloud, { recursive: true });
    expect(await grantFolder(cloud, p.options)).toMatchObject({ path: cloud });
    await expect(grantFolder("工作 资料", p.options)).rejects.toMatchObject({ code: "folder_not_allowed" });
    await expect(grantFolder(path.join(p.home, "没有"), p.options)).rejects.toMatchObject({ code: "folder_unavailable" });
    await writeFile(path.join(p.home, "文件.txt"), "x");
    await expect(grantFolder(path.join(p.home, "文件.txt"), p.options)).rejects.toMatchObject({ code: "folder_unavailable" });
    const system = path.join(p.root, "Windows"); await mkdir(system);
    await expect(grantFolder(system, { ...p.options, env: { SystemRoot: system } })).rejects.toMatchObject({ code: "folder_not_allowed" });
  });

  it("looks at where a link leads, not at its name", async () => {
    const p = await place(), alias = path.join(p.home, "看起来普通");
    await symlink(p.hostDir, alias, "junction");
    await expect(grantFolder(alias, p.options)).rejects.toMatchObject({ code: "folder_not_allowed" });
  });
});

describe("reading", () => {
  it("lists only plain text files directly in the folder, newest first", async () => {
    const p = await place(), outside = path.join(p.home, "外面.txt");
    await writeFile(outside, "outside");
    for (const name of ["a.md", "b.txt", "token 用量分析.md", "照片.png", "无扩展名", ".hidden.md", "credentials.json", "id_rsa.txt", "密码.txt"]) await writeFile(path.join(p.folder, name), "内容");
    await mkdir(path.join(p.folder, "子文件夹.md")); await mkdir(path.join(p.folder, WEIXIN_RESULTS_DIR)); await writeFile(path.join(p.folder, WEIXIN_RESULTS_DIR, "旧结果.md"), "旧");
    await link(outside, path.join(p.folder, "硬链接.txt"));
    if (process.platform !== "win32") await symlink(outside, path.join(p.folder, "链接.txt"));
    const grant = await p.grant(), files = await listMaterials(grant);
    expect(files.map((file) => file.name).sort()).toEqual(["a.md", "b.txt", "token 用量分析.md"]);
    expect(files[0]!.id).toBe("f1");
    for (const name of ["硬链接.txt", "链接.txt", ".hidden.md", "credentials.json", "密码.txt", "照片.png", "子文件夹.md", "../外面.txt", path.join(WEIXIN_RESULTS_DIR, "旧结果.md"), "没有.md"]) {
      await expect(readMaterial(grant, name), name).rejects.toMatchObject({ code: "unavailable" });
    }
  });

  it("reads a file whole or not at all, also in the older Chinese encoding", async () => {
    const p = await place(), put = (name: string, content: Buffer | string) => writeFile(path.join(p.folder, name), content);
    await put("utf8.txt", "你好"); await put("gb.txt", Buffer.of(0xc4, 0xe3, 0xba, 0xc3)); await put("bom.txt", "\uFEFF你好");
    await put("max.txt", Buffer.alloc(MATERIAL_FILE_BYTES, "x")); await put("big.txt", Buffer.alloc(MATERIAL_FILE_BYTES + 1, "x")); await put("binary.csv", Buffer.of(1, 0, 2));
    const grant = await p.grant();
    for (const name of ["utf8.txt", "gb.txt", "bom.txt"]) expect(await readMaterial(grant, name)).toBe("你好");
    expect(await readMaterial(grant, "max.txt")).toHaveLength(MATERIAL_FILE_BYTES);
    await expect(readMaterial(grant, "big.txt")).rejects.toMatchObject({ code: "too_large" });
    await expect(readMaterial(grant, "binary.csv")).rejects.toMatchObject({ code: "not_text" });
  });

  it("stops when the folder was replaced by another one or by a link", async () => {
    const p = await place(), grant = await p.grant(), moved = `${p.folder}-moved`;
    await writeFile(path.join(p.folder, "a.md"), "a");
    await rename(p.folder, moved); await mkdir(p.folder); await writeFile(path.join(p.folder, "a.md"), "其他");
    await expect(readMaterial(grant, "a.md")).rejects.toMatchObject({ code: "folder_changed" });
    await expect(saveResult(grant, { title: "x", content: "x" })).rejects.toMatchObject({ code: "folder_changed" });
    expect(await readdir(p.folder)).toEqual(["a.md"]);
    await rm(p.folder, { recursive: true }); await symlink(moved, p.folder, "junction");
    await expect(listMaterials(grant)).rejects.toMatchObject({ name: "MaterialError" });
  });
});

describe("saving", () => {
  it("only ever adds files, also for the same title at the same moment", async () => {
    const p = await place(), grant = await p.grant(), now = new Date(2026, 0, 2, 3, 4, 5), results = path.join(p.folder, WEIXIN_RESULTS_DIR);
    await mkdir(results); await writeFile(path.join(results, "周报-20260102-030405.md"), "机主自己的");
    const names = await Promise.all(Array.from({ length: 6 }, (_, index) => saveResult(grant, { title: "周报", content: `第 ${index}`, now })));
    expect(new Set(names).size).toBe(6);
    expect(names).not.toContain("周报-20260102-030405.md");
    expect(await readFile(path.join(results, "周报-20260102-030405.md"), "utf8")).toBe("机主自己的");
    for (const [index, name] of names.entries()) expect(await readFile(path.join(results, name), "utf8")).toBe(`第 ${index}`);
  });

  it("does not follow a results folder that leads elsewhere", async () => {
    const p = await place(), grant = await p.grant(), elsewhere = path.join(p.home, "别处");
    await mkdir(elsewhere); await symlink(elsewhere, path.join(p.folder, WEIXIN_RESULTS_DIR), "junction");
    await expect(saveResult(grant, { title: "x", content: "x" })).rejects.toMatchObject({ name: "MaterialError" });
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("leaves nothing behind when it is stopped before writing", async () => {
    const p = await place(), grant = await p.grant();
    await expect(saveResult(grant, { title: "周报", content: "正文", signal: AbortSignal.abort() })).rejects.toBeTruthy();
    expect(await readdir(path.join(p.folder, WEIXIN_RESULTS_DIR))).toEqual([]);
  });

  it.each(["file", "folder"])("takes back only its own unfinished file when the %s was replaced meanwhile", async (what) => {
    const p = await place(), grant = await p.grant(), now = new Date(2026, 0, 2, 3, 4, 5), results = path.join(p.folder, WEIXIN_RESULTS_DIR), file = path.join(results, `${resultFileName("周报", now)}.md`);
    let replaced = false;
    // Asked right before writing, when the new file exists and was checked.
    const signal = { throwIfAborted() {
      try {
        if (what === "file") unlinkSync(file); else { renameSync(results, `${results}-old`); mkdirSync(results); }
        writeFileSync(file, "别人的"); replaced = true;
      } catch { /* refused by the system */ }
      throw new Error("stopped");
    } } as unknown as AbortSignal;
    await expect(saveResult(grant, { title: "周报", content: "正文", now, signal })).rejects.toMatchObject({ code: "save_failed" });
    if (replaced) expect(await readFile(file, "utf8")).toBe("别人的");
    // Windows itself may refuse to replace what is open; then nothing foreign is there.
    else { expect(process.platform).toBe("win32"); expect(await readdir(results)).toEqual([]); }
  });

  it("makes a plain name out of any title", () => {
    const now = new Date(2026, 11, 2, 3, 4, 5), name = (title: string) => resultFileName(title, now);
    expect(name("  第三季度：总结 / 计划  ")).toBe("第三季度-总结-计划-20261202-030405");
    expect(name("../../etc/passwd\0.sh")).toBe("etc-passwd-sh-20261202-030405");
    expect(name("🙂")).toBe("TaroBird-20261202-030405");
    expect(name("CON")).toBe("CON-20261202-030405");
    expect([...name("长".repeat(200))].length).toBe(56);
  });
});

describe("wording of files", () => {
  it("is recognized as a long run, a whole file or a very short file, and answers are left alone", () => {
    const file = "周一写提纲，周二团队讨论，周五发布。";
    expect(copiesMaterial(`原文：${file}`, [file])).toBe(true);
    expect(copiesMaterial("周一 写提纲\n周二 团队讨论\n周五 发布", [file])).toBe(true);
    expect(copiesMaterial("这周的安排是先写提纲，再讨论，周五发布，一共三步。", [file])).toBe(false);
    const long = Array.from({ length: 100 }, (_, index) => `第${index}条记录说明了情况。`).join("\n");
    expect(copiesMaterial(`节选：${long.slice(300, 700)}`, [long])).toBe(true);
    expect(copiesMaterial(`节选：${long.slice(300, 380)}`, [long])).toBe(false);
    // One word or number is what was asked for.
    expect(copiesMaterial("42", ["42"])).toBe(false);
    expect(copiesMaterial("好", ["好"])).toBe(false);
    expect(copiesMaterial("这份文件只有「待定」两个字，没有写日期，也没有写负责人。", ["待定"])).toBe(false);
    expect(copiesMaterial("第三季度销售总结", ["第三季度销售总结，以及很多别的内容和数字"], COPIED_NAME_CHARS)).toBe(false);
    expect(copiesMaterial("账户一二三四五六七八九十的余额不足", ["账户一二三四五六七八九十的余额不足，请处理，以及很多别的内容和数字"], COPIED_NAME_CHARS)).toBe(true);
  });
});
