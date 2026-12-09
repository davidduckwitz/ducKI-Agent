import { it, expect, vi } from "vitest";
import { Agent } from "../src/agent";
import { createWorkflowTools } from "../src/workflow/workflow-tools";

// A call rejected before execution (here: preflight, missing project name) got its tool_call
// event but never a tool_result, so its UI chip spun forever.
it("emits tool_result for a call rejected in preflight", async () => {
  let n = 1;
  const known: Record<string, any> = {
    getAllSettings: async () => [], getDynamicToolByName: async () => undefined, getSetting: async () => undefined,
    getEverUsedSkills: async () => [], createConversation: async (d: any) => ({ id: 1, name: d.name }),
    addMessage: async (d: any) => ({ id: n++, ...d }), getMessages: async () => [],
  };
  const db = new Proxy(known, { get: (t, p: string) => (p in t ? t[p] : async () => undefined) }) as any;
  let i = 0;
  const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
  const generate = vi.fn(async () => {
    i++;
    if (i === 1) return { content: "", model: "m", usage, finishReason: "tool_calls",
      toolCalls: [{ id: "c1", type: "function", function: { name: "project", arguments: JSON.stringify({ action: "create" }) } }] };
    return { content: "fertig", model: "m", usage, finishReason: "stop", toolCalls: [] };
  });
  const provider = { model: "m", generate, generateStream: generate, supportsStreaming: () => false, supportsNativeTools: () => true } as any;
  const agent = new Agent(provider, db, undefined, { enablePlanning: false, enableReflection: false, disableQualityPasses: true, maxIterations: 4 });
  for (const t of createWorkflowTools(db)) agent.executor.registerTool(t);
  const events: any[] = [];
  await agent.run("Lege ein Projekt an", { agentMode: "full", onEvent: (e: any) => events.push(e) });

  const call = events.find((e) => e.type === "tool_call");
  const result = events.find((e) => e.type === "tool_result");
  expect(call).toBeDefined();
  expect(result?.data).toMatchObject({ toolName: "project", success: false, callId: call.data.callIds[0] });
}, 60000);
