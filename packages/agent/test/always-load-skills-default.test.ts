import { describe, it, expect } from "vitest";
import { RuntimeControlsLoader } from "../src/config/runtime-controls-loader";

const base = {
  maxIterations: 10, timeoutMs: 60000, qualityPassTimeoutMs: 10000, enableAutoMemory: false,
  enableReflection: false, maxConsecutiveToolFailures: 3, maxRepeatedToolCall: 3,
  staleReadLoopThreshold: 3, enableAutoSkillSelection: true, autoSkillScoreThreshold: 0.6,
  autoSkillMarginThreshold: 0.2, autoSkillMinInputLength: 20, autoSkillMinOverlap: 2,
};

function loaderWith(settings: Array<{ key: string; value: string }>) {
  const db = { getAllSettings: async () => settings } as any;
  const provider = { model: "m" } as any;
  return new RuntimeControlsLoader(db, provider);
}

// The core rulebook skill is always loaded unless the user configured the list themselves.
describe("ALWAYS_LOAD_SKILLS default", () => {
  it("defaults to ducki-basics when unset", async () => {
    const controls = await loaderWith([]).loadRuntimeControls(base);
    expect(controls.alwaysLoadSkills).toEqual(["ducki-basics"]);
  });

  it("respects an explicit empty list", async () => {
    const controls = await loaderWith([{ key: "ALWAYS_LOAD_SKILLS", value: "[]" }]).loadRuntimeControls(base);
    expect(controls.alwaysLoadSkills).toEqual([]);
  });

  it("respects a user-chosen list", async () => {
    const controls = await loaderWith([{ key: "ALWAYS_LOAD_SKILLS", value: "[\"llm-wiki\"]" }]).loadRuntimeControls(base);
    expect(controls.alwaysLoadSkills).toEqual(["llm-wiki"]);
  });
});
