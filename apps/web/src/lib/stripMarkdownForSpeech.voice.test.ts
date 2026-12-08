import { describe, expect, it } from "vitest";
import { stripMarkdownForSpeech } from "./stripMarkdownForSpeech";
import { stripClientContext, VOICE_ANSWER_HINT } from "./voiceAnswerContext";

describe("stripMarkdownForSpeech tables/html", () => {
  it("replaces a table with a placeholder and keeps surrounding text", () => {
    const out = stripMarkdownForSpeech("Hier die Preise:\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nFertig.");
    expect(out).toContain("Tabelle, siehe Bildschirm");
    expect(out).not.toContain("1 2");
    expect(out).toContain("Fertig");
  });
  it("replaces html fences", () => {
    expect(stripMarkdownForSpeech("```html\n<b>x</b>\n```")).toBe("HTML-Vorschau, siehe Bildschirm.");
  });
});

describe("stripClientContext", () => {
  it("removes the voice hint and screen-share note", () => {
    const msg = "Frage?" + "\n\n[Screen sharing is active. Use screen_share.]" + VOICE_ANSWER_HINT;
    expect(stripClientContext(msg)).toBe("Frage?");
  });
});
