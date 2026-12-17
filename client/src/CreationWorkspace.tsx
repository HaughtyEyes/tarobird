import { ChevronRight, ChevronUp } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { t } from "./i18n.js";

/** Collapse the choices, not their state. Keep a draft path or folder name through a peek at the form. */
export function CreationWorkspace({ phone, value, children }: { phone: boolean; value: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!phone) return <>{children}</>;
  return <div className="creation-workspace">
    <button type="button" className="creation-workspace-toggle" aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(!open)}>
      <span>{t("工作区")}</span>
      {!open && <span className="creation-workspace-value">{value}</span>}
      {open ? <ChevronUp size={17} aria-hidden="true"/> : <ChevronRight size={17} aria-hidden="true"/>}
    </button>
    <div id={id} className="creation-workspace-choices" hidden={!open}>{children}</div>
  </div>;
}
