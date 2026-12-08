import { useEffect, useMemo, useState } from "react";
import { useAppStore, type ToolCallRecord } from "../../lib/store";
import type { WikiFocusRequest } from "./voice3d/wikiFocus";

/** How long the backdrop stays on a finished lookup before spinning freely again. */
const HOLD_AFTER_RESULT_MS = 9000;
/** Safety net for a lookup whose result event never arrives. */
const MAX_SEARCH_MS = 30000;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/** The backdrop request for one wiki tool call, or null when it gives nothing to point at. */
export function wikiFocusFromCall(call: ToolCallRecord): WikiFocusRequest | null {
  if (call.toolName.toLowerCase() !== "wiki" || call.status === "failed") return null;
  const input = call.input ?? {};
  const data = (call.result?.data && typeof call.result.data === "object" ? call.result.data : {}) as Record<string, unknown>;
  const query = str(input["query"]) ?? str(input["title"]);
  const inputIds = [str(input["sourceFile"]), ...strings(input["seedIds"])].filter((id): id is string => !!id);
  if (call.status === "executing") {
    if (!query && inputIds.length === 0) return null;
    return { phase: "searching", query, ids: inputIds };
  }
  const ids = [...strings(data["matchedFiles"]), str(data["sourceFile"])].filter((id): id is string => !!id);
  if (ids.length === 0 && !query && inputIds.length === 0) return null;
  return { phase: "found", ids: ids.length ? ids : inputIds, query };
}

/**
 * Follows the agent's latest wiki tool call for the voice backdrop: "searching" while it
 * runs, "found" with the hit files once it returns, then back to the free spin after a
 * few seconds.
 */
export function useWikiFocusRequest(): WikiFocusRequest | null {
  const latest = useAppStore((s) => {
    for (let i = s.toolCalls.length - 1; i >= 0; i--) {
      if (s.toolCalls[i]!.toolName.toLowerCase() === "wiki") return s.toolCalls[i]!;
    }
    return undefined;
  });
  const request = useMemo(() => (latest ? wikiFocusFromCall(latest) : null), [latest]);
  const [expired, setExpired] = useState<string | null>(null);

  const key = latest ? `${latest.id}:${latest.status}` : null;
  useEffect(() => {
    if (!latest || !request) return;
    const started = Date.parse(latest.completedAt ?? latest.timestamp);
    const hold = latest.status === "executing" ? MAX_SEARCH_MS : HOLD_AFTER_RESULT_MS;
    const remaining = Number.isFinite(started) ? started + hold - Date.now() : hold;
    if (remaining <= 0) {
      setExpired(key);
      return;
    }
    const timer = setTimeout(() => setExpired(key), remaining);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return key && expired === key ? null : request;
}
