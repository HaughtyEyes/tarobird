import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export async function readInput(file: string, maximum: number): Promise<string> {
  if (!file.trim() || file.includes("\0")) throw new Error("输入文件路径无效。");
  const checked = await lstat(file);
  if (!checked.isFile() || checked.size === 0 || checked.size > maximum) {
    throw new Error("输入须为大小受限、非空的普通文件，不能使用符号链接或设备文件。");
  }
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const bytes = Buffer.alloc(checked.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length === 0 || length > maximum) throw new Error("输入文件内容为空或超出大小限制。");
    return bytes.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}
