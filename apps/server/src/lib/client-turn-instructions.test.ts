import { describe, expect, it } from "vitest";
import { splitClientTurnInstructions } from "./client-turn-instructions.js";

describe("splitClientTurnInstructions", () => {
  it("passes a plain message through untouched", () => {
    expect(splitClientTurnInstructions("Wie spät ist es?")).toEqual({ message: "Wie spät ist es?" });
  });

  it("takes instructions from the separate field", () => {
    expect(splitClientTurnInstructions("Frage", "  Voice-Modus: kurz  ")).toEqual({
      message: "Frage",
      turnInstructions: "Voice-Modus: kurz",
    });
  });

  it("splits a legacy trailing voice block off the user's text", () => {
    const msg = "Frage?\n\n[Screen sharing is active. Use screen_share.]\n\n[Voice-Modus: Beginne mit 1-3 Sätzen. ```html-Block.]";
    expect(splitClientTurnInstructions(msg)).toEqual({
      message: "Frage?\n\n[Screen sharing is active. Use screen_share.]",
      turnInstructions: "Voice-Modus: Beginne mit 1-3 Sätzen. ```html-Block.",
    });
  });

  it("prefers the field when both are present", () => {
    expect(splitClientTurnInstructions("Frage\n\n[Voice-Modus: alt]", "Voice-Modus: neu")).toEqual({
      message: "Frage",
      turnInstructions: "Voice-Modus: neu",
    });
  });
});
