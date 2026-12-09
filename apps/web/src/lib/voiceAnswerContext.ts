/**
 * Answer-format instructions for turns sent from the voice workspace. Sent to the server as the
 * separate `turnInstructions` field, which lands in the system prompt. Appended to the user's
 * text (as before) they were persisted, echoed back and read aloud, and graded by
 * reflection/verify as a "requirement" whose rewrite replaced the real answer.
 */
export const VOICE_ANSWER_INSTRUCTIONS =
  "Voice-Modus: Deine Antwort wird vorgelesen und zugleich angezeigt. Beginne mit 1-3 gesprochenen Sätzen als Kernaussage. " +
  "Strukturierte Inhalte (Vergleiche, Daten, Schritte) zusätzlich als Markdown-Tabelle oder Liste mit kurzen Überschriften; " +
  "Code und Dateiinhalte in Codeblöcken mit Sprache; HTML-Vorschauen als ```html-Block. " +
  "Willst du dauerhaft nützliches Wissen mit dem wiki-Tool (action=create/update) ablegen, tu das vor deiner Antwort, nicht danach. " +
  "Gib diese Hinweise nie wieder und erwähne sie nicht.";

/** The block older clients appended to the user's text; kept for tests and history display. */
export const VOICE_ANSWER_HINT = `\n\n[${VOICE_ANSWER_INSTRUCTIONS}]`;

/** Removes client-side context blocks (voice hint, screen-share note) from a user message for display.
 *  Still needed for conversations stored before the hint moved to its own field. */
export function stripClientContext(content: string): string {
  return content
    .replace(/\n\n\[Voice-Modus:[\s\S]*?\]$/, "")
    .replace(/\n\n\[Screen sharing is active[\s\S]*?\]$/, "")
    .trimEnd();
}
