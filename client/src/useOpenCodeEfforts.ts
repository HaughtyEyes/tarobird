import { useEffect, useState } from "react";
import { modelChoiceSchema, modelSettingsSchema, type ModelSettings } from "../../src/client-protocol/model.js";
import type { HubConnection } from "./connection.js";

type Choice = { id: string; efforts: readonly string[] };
type Answer = { connection: HubConnection; url: string; choice: Choice; efforts: ModelSettings["customEfforts"] };

/** A slow/large OpenCode catalog may only have the default for a model. Ask
 * for that selection once. Never reuse a late answer across Hosts or catalogs. */
export function useOpenCodeEfforts(
  connection: HubConnection, choice: Choice | undefined, botId?: string, workspace?: string,
) {
  const [answer, setAnswer] = useState<Answer>();
  const url = choice?.id && choice.efforts.length === 1 && choice.efforts[0] === ""
    ? botId
      ? `/api/bots/${encodeURIComponent(botId)}/model?${new URLSearchParams({ openCodeModel: choice.id })}`
      : `/api/bots/catalog/opencode?${new URLSearchParams({ model: choice.id, ...(workspace ? { workspace } : {}) })}`
    : "";
  useEffect(() => {
    if (!url || !choice) return;
    const request = new AbortController();
    // A rapidly changing selection or workspace should not start a CLI per keystroke.
    const timer = setTimeout(() => {
      void connection.http(url, { signal: request.signal }).then(raw => {
        if (request.signal.aborted) return;
        const settings = botId ? modelSettingsSchema.parse(raw) : undefined;
        if (settings && settings.engine !== "opencode") return;
        const match = settings ? settings.choices.find(item => item.id === choice.id) : modelChoiceSchema.nullable().parse(raw);
        if (match?.id === choice.id && match.efforts.length > 1) {
          setAnswer({ connection, url, choice, efforts: match.efforts });
        }
      }).catch(() => { /* Older Hosts and offline models retain the native default. */ });
    }, 180);
    return () => { clearTimeout(timer); request.abort(); };
  }, [connection, choice, url, botId]);
  return answer?.connection === connection && answer.url === url && answer.choice === choice ? answer.efforts : undefined;
}
