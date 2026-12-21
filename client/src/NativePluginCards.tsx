import { useState } from "react";
import { AlertTriangle, BadgeCheck, Cpu } from "lucide-react";
import { t } from "./i18n.js";
import { enableNativePlugin, openNativePlugin, removeNativePlugin, type NativePlugin, type NativePluginPermission } from "./native-plugins.js";

export function nativePluginError(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case "native_plugin_unsupported": return t("此插件包含本机程序，只能在 TaroBird 桌面版安装。");
    case "native_plugin_verifier_unavailable": return t("此版本的 TaroBird 无法验证本机程序插件。请安装正式版后重试。");
    case "native_plugin_untrusted": return t("插件包没有有效的 TaroBird 官方签名，已阻止安装。");
    case "native_plugin_modified": return t("插件文件已损坏或被修改。请重新安装插件。");
    case "native_plugin_invalid": case "native_plugin_unreadable": return t("无法读取插件文件。请重新获取完整的插件包。");
    case "native_plugin_too_large": return t("插件包超过大小限制。请选择较小的插件包。");
    case "native_plugin_wrong_platform": return t("此插件包适用于另一种系统或处理器。请下载与这台电脑对应的版本。");
    case "native_plugin_app_outdated": return t("请先更新 TaroBird，再使用此插件。");
    case "native_plugin_older_version": return t("此插件包的版本低于已安装的版本。请选择较新的插件包。");
    case "native_plugin_version_conflict": return t("同一版本的插件内容或权限与已安装版本不同。请选择较新的插件包。");
    case "native_plugin_busy": return t("插件正在使用中。请先结束插件里的工作，再重试。");
    case "native_plugin_disabled": return t("插件已停用。请先启用。");
    case "native_plugin_start_failed": return t("插件启动失败。请重启 TaroBird 后重试。");
    default: return t("插件操作未完成，请重试。");
  }
}

function permissionLabel(permission: NativePluginPermission): string {
  switch (permission) {
    case "microphone": return t("麦克风");
    case "system-audio": return t("其他 App 的声音");
    case "conversations": return t("收发所选会话的消息");
    case "network": return t("访问网络");
    case "local-programs": return t("启动本机程序");
  }
}

export function nativePluginTitle(plugin: NativePlugin, locale: string): string {
  const name = plugin.name;
  return name ? (locale === "zh" ? name.zh : locale === "ja" ? name.ja ?? name.en : name.en) : plugin.id;
}

export function NativePluginCards({ plugins, locale, report }: {
  plugins: readonly NativePlugin[]; locale: string; report: (feedback: { text: string; error?: boolean } | undefined) => void;
}) {
  const [busy, setBusy] = useState<string>();
  const run = async (plugin: NativePlugin, work: () => Promise<string | undefined>) => {
    setBusy(plugin.id); report(undefined);
    try { const text = await work(); if (text) report({ text }); }
    catch (error) { report({ text: nativePluginError(error), error: true }); }
    finally { setBusy(undefined); }
  };
  return <>{plugins.map(plugin => {
    const title = nativePluginTitle(plugin, locale), description = plugin.description;
    return <article key={plugin.id} className="plugin-card" data-plugin-id={plugin.id} data-installed="true" data-native-plugin="true">
      <div className="plugin-card-head">
        <span className="plugin-art-badge is-md" aria-hidden="true"><Cpu size={20}/></span>
        <div className="plugin-card-title">
          <div className="plugin-card-title-row">
            <h4>{title}</h4>
            {!plugin.problem && <BadgeCheck className="plugin-verified-mark" size={15} aria-label={t("官方插件")}/>}
          </div>
          <p className="plugin-card-byline">{[t("本机程序插件"), plugin.version && `v${plugin.version}`, !plugin.enabled && !plugin.problem && t("已停用")].filter(Boolean).join(" · ")}</p>
        </div>
      </div>
      {description && <p className="plugin-card-desc">{locale === "zh" ? description.zh : locale === "ja" ? description.ja ?? description.en : description.en}</p>}
      {plugin.problem && <p className="native-plugin-problem" role="status"><AlertTriangle size={14} aria-hidden="true"/>{nativePluginError(new Error(plugin.problem))}</p>}
      {!!plugin.permissions?.length && <div className="plugin-card-capabilities" aria-label={t("所需能力")}>
        {plugin.permissions.map(permission => <span key={permission} className="plugin-capability-chip">{permissionLabel(permission)}</span>)}
      </div>}
      <div className="plugin-card-footer native-plugin-actions">
        <button type="button" className="secondary" disabled={busy === plugin.id} onClick={() => void run(plugin, async () => (await removeNativePlugin(plugin.id)).removed
          ? t("已移除插件「{0}」。它保存的记录和设置仍在这台电脑上。", title) : undefined)}>{t("移除")}</button>
        {!plugin.problem && <button type="button" className="secondary" disabled={busy === plugin.id} onClick={() => void run(plugin, async () => {
          await enableNativePlugin(plugin.id, !plugin.enabled);
          return plugin.enabled ? t("已停用插件「{0}」", title) : t("已启用插件「{0}」", title);
        })}>{plugin.enabled ? t("停用") : t("启用")}</button>}
        {!plugin.problem && plugin.enabled && <button type="button" className="primary" disabled={busy === plugin.id}
          onClick={() => void run(plugin, async () => { await openNativePlugin(plugin.id); return undefined; })}>{t("打开")}</button>}
      </div>
    </article>;
  })}</>;
}
