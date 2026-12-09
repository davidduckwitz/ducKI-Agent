import { describe, expect, it, vi } from "vitest";
import { Agent } from "../src/agent";

/**
 * Regression: a run that used its last iteration on a tool batch ended with the text the model
 * wrote BEFORE those tools ran ("Ich korrigiere das noch..."), so in voice mode the agent
 * announced work and never reported that it was done. It now gets one tool-free wrap-up turn.
 */
function stubDb() {
  let nextId = 1;
  const known: Record<string, (...args: any[]) => any> = {
    getAllSettings: async () => [],
    getDynamicToolByName: async () => undefined,
    getSetting: async () => undefined,
    getEverUsedSkills: async () => [],
    createConversation: async (data: { name: string }) => ({ id: 1, name: data.name }),
    addMessage: async (data: any) => ({ id: nextId++, ...data }),
    getMessages: async () => [],
  };
  return new Proxy(known, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return async () => undefined;
    },
  }) as any;
}

describe("iteration-limit wrap-up", () => {
  it("reports the outcome instead of ending on the pre-tool announcement", async () => {
    let generation = 0;
    const generate = vi.fn(async (messages: any[]) => {
      const last = messages[messages.length - 1];
      const wrapUpAsked = messages.some(
        (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("step budget for this run is used up")
      );
      if (wrapUpAsked) {
        return {
          content: "Fertig: Die Seite liegt unter chs-bericht/index.html.",
          model: "m",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          toolCalls: [],
        };
      }
      void last;
      const index = generation++;
      return {
        content: `Ich korrigiere jetzt Teil ${index + 1}.`,
        model: "m",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "tool_calls",
        toolCalls: [
          { id: `c${index}`, type: "function", function: { name: "probe", arguments: `{"n":${index}}` } },
        ],
      };
    });
    const provider = {
      model: "m",
      generate,
      generateStream: generate,
      supportsStreaming: () => false,
      supportsNativeTools: () => true,
    } as any;
    const agent = new Agent(provider, stubDb(), undefined, {
      enablePlanning: false,
      enableReflection: false,
      disableQualityPasses: true,
      maxIterations: 3,
    });
    agent.executor.registerTool({
      name: "probe",
      description: "test probe",
      definition: { name: "probe", description: "test", parameters: { type: "object", properties: {} } },
      execute: async () => ({ success: true, data: { ok: true } }),
    } as any);

    const result = await agent.run("Baue die Seite und korrigiere sie.", { agentMode: "full" });

    expect(result.response).toContain("Fertig: Die Seite liegt unter chs-bericht/index.html.");
    expect(result.response).not.toContain("Ich korrigiere jetzt");
    // Wrap-up call is offered the tool schemas (Anthropic needs them next to tool_use history).
    const wrapCall = generate.mock.calls.find(([msgs]) =>
      (msgs as any[]).some((m) => typeof m.content === "string" && m.content.includes("step budget for this run is used up"))
    );
    expect(wrapCall?.[1]?.tools?.length).toBeGreaterThan(0);
  });
});
