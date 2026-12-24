import { Capacitor, registerPlugin } from "@capacitor/core";
import { MAX_FILE_BYTES } from "../../src/client-protocol/index.js";
import { t } from "./i18n.js";

type Movie = { cancelled?: false; id: string; size: number };
interface LivePhotoBridge {
  pick(): Promise<{ cancelled: true } | Movie>;
  readChunk(input: { id: string; offset: number }): Promise<{ data: string }>;
  discard(input: { id: string }): Promise<void>;
}

const livePhoto = registerPlugin<LivePhotoBridge>("TaroBirdLivePhoto");

export function canPickLivePhoto() {
  return Capacitor.getPlatform() === "ios" && Capacitor.isPluginAvailable("TaroBirdLivePhoto");
}

/** Convert only the explicit Live Photo choice. Do not turn a still-photo
 * attachment into a recording or accidentally send the audio it contains. */
export async function pickLivePhoto(stillCurrent: () => boolean): Promise<File | undefined> {
  const result = await livePhoto.pick();
  if (result.cancelled) return;
  try {
    if (!stillCurrent()) return;
    if (!/^TaroBird-Live-[0-9a-f-]{36}\.mov$/i.test(result.id) ||
        !Number.isSafeInteger(result.size) || result.size <= 0 || result.size > MAX_FILE_BYTES) throw new Error("live_photo_invalid");
    const parts: BlobPart[] = [];
    for (let offset = 0; offset < result.size;) {
      const { data } = await livePhoto.readChunk({ id: result.id, offset });
      if (!stillCurrent()) return;
      const bytes = atob(data);
      if (!bytes.length || bytes.length > 256 * 1024 || bytes.length + offset > result.size) throw new Error("live_photo_incomplete");
      const chunk = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) chunk[i] = bytes.charCodeAt(i);
      parts.push(chunk);
      offset += chunk.length;
    }
    return new File(parts, "Live-" + result.id.slice(14, 22) + ".mov", { type: "video/quicktime" });
  } finally {
    // Even switching hosts during a download must release the temporary clip.
    await livePhoto.discard({ id: result.id }).catch(() => {});
  }
}

export function livePhotoError(error: unknown) {
  if (error instanceof Error && error.message === "live_photo_access") {
    return t("请在 iPhone 设置中允许 TaroBird 访问这张实况照片，或在「照片」中存储为视频后再添加。");
  }
  return t("未能读取实况照片的动态片段。请重试，或在「照片」中存储为视频后再添加。");
}
