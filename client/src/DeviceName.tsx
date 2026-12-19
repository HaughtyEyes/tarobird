import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { deviceOperationError } from "./device-errors.js";
import { Pencil } from "lucide-react";
import { t, useLocale } from "./i18n.js";

export function DeviceName({ id, name, rename, disabled = false, dirtyChange, label }: { label?: string; disabled?: boolean; id: string; name: string; rename: (id: string, name: string) => Promise<void>; dirtyChange?: (id: string, dirty: boolean) => void }) {
  useLocale();
  const [editing, setEditing] = useState(false), [original, setOriginal] = useState(name), [value, setValue] = useState(name);
  const [error, setError] = useState<unknown>(), [saving, setSaving] = useState(false);
  const savingRef = useRef(false), input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  useEffect(() => { if (error && !saving && !disabled) input.current?.focus(); }, [error, saving, disabled]);
  useLayoutEffect(() => { dirtyChange?.(id, editing && value !== original); }, [id, editing, value, original, dirtyChange]);
  useLayoutEffect(() => () => { dirtyChange?.(id, false); }, [id, dirtyChange]);
  // The name button is replaced by the form; return focus to it afterwards.
  const button = useRef<HTMLButtonElement>(null), restore = useRef(false);
  useEffect(() => { if (!editing && !disabled && restore.current) { restore.current = false; button.current?.focus(); } }, [editing, disabled]);
  const finish = () => { restore.current = true; setEditing(false); };
  return editing ? <form className="device-rename" onSubmit={(e) => {
    e.preventDefault(); if (savingRef.current || disabled || !value.trim()) return;
    if (value.trim() === name) { finish(); return; }
    savingRef.current = true; setSaving(true); setError(undefined);
    void rename(id, value.trim()).then(finish).catch((error: unknown) => setError(() => error)).finally(() => { savingRef.current = false; setSaving(false); });
  }}><input ref={input} autoFocus aria-invalid={!!error} aria-describedby={error ? errorId : undefined} aria-label={t("设备新名称")} value={value} maxLength={100} required disabled={saving || disabled} onChange={(e) => { setValue(e.target.value); setError(undefined); }}/><button type="submit" disabled={saving || disabled || !value.trim()}>{saving ? t("正在保存…") : t("保存")}</button><button type="button" disabled={saving} onClick={() => { setValue(name); finish(); }}>{t("取消")}</button>{!!error && <small id={errorId} role="alert" className="error-text">{deviceOperationError(error)}</small>}</form> : <button ref={button} disabled={disabled} className="device-name" aria-label={t("重命名设备 {0}", name)} onClick={() => { setValue(name); setOriginal(name); setError(undefined); setEditing(true); }}>{label ?? name}<Pencil size={13} aria-hidden="true"/></button>;
}
