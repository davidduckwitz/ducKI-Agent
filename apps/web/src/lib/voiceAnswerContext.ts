/**
 * Hint appended to messages sent from the voice workspace so the agent answers in a way that
 * works both spoken and on screen. Wrapped in a fixed marker so the UI can hide it again
 * (stripClientContext) - the same mechanism as the screen-share context.
 */
export const VOICE_ANSWER_HINT =
  "\n\n[Voice-Modus: Beginne mit 1-3 gesprochenen Sätzen als Kernaussage. Strukturierte Inhalte (Vergleiche, Daten, Schritte) zusätzlich als Markdown-Tabelle oder Liste mit kurzen Überschriften; Code und Dateiinhalte in Codeblöcken mit Sprache; HTML-Vorschauen als ```html-Block. Lies Tabellen und Code nicht vor. Dauerhaft nützliches Wissen aus dieser Sitzung mit dem wiki-Tool (action=create/update) ablegen.]";

/** Removes client-side context blocks (voice hint, screen-share note) from a user message for display. */
export function stripClientContext(content: string): string {
  return content
    .replace(/\n\n\[Voice-Modus:[\s\S]*?\]$/, "")
    .replace(/\n\n\[Screen sharing is active[\s\S]*?\]$/, "")
    .trimEnd();
}
