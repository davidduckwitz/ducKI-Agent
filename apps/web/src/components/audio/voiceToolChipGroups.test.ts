import { describe, expect, it } from "vitest";
import type { ToolCallRecord } from "../../lib/store";
import { groupToolCalls } from "./voiceToolChipGroups";

let n = 0;
function fs(action: string, path: string, status: ToolCallRecord["status"] = "completed"): ToolCallRecord {
  n++;
  return { id: `c${n}`, toolName: "filesystem", action, timestamp: new Date(n * 1000).toISOString(), input: { action, path }, status } as ToolCallRecord;
}

describe("groupToolCalls", () => {
  it("folds writes and edits of one file into a single chip showing the newest call", () => {
    const p = "C:\Users\kunde\DucKI\shared-workspace\chs\index.html";
    const calls = [fs("write", p), fs("edit", p), fs("edit", p), fs("edit", p, "executing")];
    const groups = groupToolCalls(calls);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.call).toBe(calls[3]);
    expect(groups[0]!.ids).toEqual(calls.map((c) => c.id));
  });

  it("keeps reads and other files separate and orders groups by their newest call", () => {
    const a = fs("edit", "/shared-workspace/a.html");
    const read = fs("read", "/shared-workspace/a.html");
    const b = fs("edit", "/shared-workspace/b.html");
    const a2 = fs("edit", "/shared-workspace/A.html");
    const groups = groupToolCalls([a, read, b, a2]);
    expect(groups.map((g) => g.call.id)).toEqual([read.id, b.id, a2.id]);
    expect(groups[2]!.ids).toEqual([a.id, a2.id]);
  });
});
