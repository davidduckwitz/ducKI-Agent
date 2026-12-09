import type { ToolCallRecord } from "../../lib/store";
import { presentToolCall } from "../../lib/toolPresentation";

export interface ToolChipGroup {
  /** Stable React key: the file for grouped writes, otherwise the call id. */
  key: string;
  /** Newest call of the group - its status and title are what the chip shows. */
  call: ToolCallRecord;
  /** Every call folded into this chip (closing the chip closes all of them). */
  ids: string[];
}

/**
 * Folds repeated writes to the same file (create, append, a run of edits) into one chip that
 * updates in place - a page fixed in eight edits used to stack eight identical "Datei
 * bearbeitet · index.html" chips. Other calls stay one chip each. Ordered by each group's
 * newest call, oldest first (same order as the input).
 */
export function groupToolCalls(calls: ToolCallRecord[]): ToolChipGroup[] {
  const groups = new Map<string, ToolChipGroup>();
  const order: string[] = [];
  for (const call of calls) {
    const view = presentToolCall(call);
    const path = view.kind === "file-write" && view.path ? view.path.replaceAll("\\", "/").toLowerCase() : undefined;
    const key = path ? `file:${path}` : call.id;
    const existing = groups.get(key);
    if (existing) {
      existing.call = call;
      existing.ids.push(call.id);
      order.splice(order.indexOf(key), 1);
    } else {
      groups.set(key, { key, call, ids: [call.id] });
    }
    order.push(key);
  }
  return order.map((key) => groups.get(key)!);
}
