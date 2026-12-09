import { describe, it, expect } from "vitest";
import { Agent } from "../src/agent";

/**
 * Voice-mode regression: the voice answer-format hint used to be appended to the user's text,
 * so it was persisted, echoed back (and read aloud) and graded by reflection/verify as one of
 * the user's requirements. It now arrives as `turnInstructions` and belongs in the system
 * prompt only.
 */
function stubDb() {
  const known: Record<string, (...args: any[]) => any> = {
    getAllSettings: async () => [],
    getDynamicToolByName: async () => undefined,
    getSetting: async () => undefined,
  };
  return new Proxy(known, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return async () => undefined;
    },
  }) as any;
}

describe("turnInstructions", () => {
  it("goes into the system prompt and never into the user's turn", async () => {
    const seen: Array<Array<{ role: string; content: unknown }>> = [];
    const reply = { content: "Es ist zwölf Uhr.", model: "test-model", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    const provider = {
      model: "test-model",
      generate: async (messages: any[]) => { seen.push(messages); return reply; },
      generateStream: async (messages: any[]) => { seen.push(messages); return reply; },
      supportsStreaming: () => false,
    } as any;

    const agent = new Agent(provider, stubDb(), undefined, { enablePlanning: false, enableReflection: false });
    const marker = "Voice-Modus: TESTMARKER-kurz antworten";
    await agent.run("Wie spät ist es?", { turnInstructions: marker });

    expect(seen.length).toBeGreaterThan(0);
    const first = seen[0]!;
    const system = first.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
    const user = first.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
    expect(system).toContain("## Instructions for this turn");
    expect(system).toContain(marker);
    expect(user).toContain("Wie spät ist es?");
    expect(user).not.toContain("TESTMARKER");
  });
});
