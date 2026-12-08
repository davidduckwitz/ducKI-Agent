import { create } from "zustand";
import { useAppStore, type ToolCallRecord } from "./store";
import { presentToolCall } from "./toolPresentation";

const MAX_ENTRIES = 200;

export interface ShellActivity {
  id: string;
  conversationId?: number;
  command: string;
  action?: string;
  cwd?: string;
  status: ToolCallRecord["status"];
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  output?: string;
  error?: string;
  processId?: string;
}

interface ShellActivityState {
  entries: ShellActivity[];
  clear: () => void;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function toShellActivity(call: ToolCallRecord): ShellActivity | null {
  if (presentToolCall(call).kind !== "shell") return null;
  const input = call.input ?? {};
  const data = (call.result?.data && typeof call.result.data === "object" ? call.result.data : {}) as Record<string, unknown>;
  const exit = data["exitCode"] ?? data["code"];
  return {
    id: call.id,
    conversationId: call.conversationId,
    command: str(input["command"]) ?? str(input["cmd"]) ?? str(input["summary"]) ?? call.toolName,
    action: call.action,
    cwd: str(input["cwd"]) ?? str(data["cwd"]),
    status: call.status,
    startedAt: call.timestamp,
    completedAt: call.completedAt,
    exitCode: typeof exit === "number" ? exit : undefined,
    stdout: str(data["stdout"]),
    stderr: str(data["stderr"]),
    output: str(data["output"]) ?? str(data["combined"]),
    error: call.status === "failed" ? call.result?.error : undefined,
    processId: str(data["processId"]) ?? (typeof data["processId"] === "number" ? String(data["processId"]) : undefined),
  };
}

/**
 * Agent shell calls, kept beyond the store's 50-entry tool-call window so the sidebar's Shell
 * tab can show a session's whole command history. Fed by a subscription to useAppStore.
 */
export const useShellActivityStore = create<ShellActivityState>((set) => ({
  entries: [],
  clear: () => set({ entries: [] }),
}));

useAppStore.subscribe((state, prev) => {
  if (state.toolCalls === prev.toolCalls) return;
  const updates = state.toolCalls.map(toShellActivity).filter((e): e is ShellActivity => e !== null);
  if (updates.length === 0) return;
  useShellActivityStore.setState((current) => {
    const byId = new Map(current.entries.map((e) => [e.id, e]));
    let changed = false;
    for (const entry of updates) {
      const existing = byId.get(entry.id);
      if (!existing || existing.status !== entry.status || existing.completedAt !== entry.completedAt) {
        byId.set(entry.id, entry);
        changed = true;
      }
    }
    if (!changed) return current;
    return { entries: Array.from(byId.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).slice(-MAX_ENTRIES) };
  });
});
