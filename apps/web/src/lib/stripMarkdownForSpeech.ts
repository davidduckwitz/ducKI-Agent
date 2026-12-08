/**
 * Converts markdown-ish agent output into plain speakable text before handing it to TTS.
 * Not a full markdown parser - just enough so the synthesizer doesn't read out literal
 * "asterisk asterisk", "hash hash", fenced code markers, or raw link syntax.
 */
export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```html?\b[\s\S]*?```/gi, " HTML-Vorschau, siehe Bildschirm. ") // html fences
    .replace(/```[\s\S]*?```/g, " Code-Block. ") // fenced code -> spoken placeholder
    // GFM table (header row + divider + rows) -> one spoken placeholder instead of every cell.
    .replace(/^[^\n]*\|[^\n]*\n[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*(?:\n[^\n]*\|[^\n]*)*/gm, " Tabelle, siehe Bildschirm. ")
    // Raw HTML block -> placeholder.
    .replace(/^\s*<(table|div|section|article|details|svg|ul|ol)\b[\s\S]*?(?:\n[ \t]*\n|$(?![\s\S]))/gim, " HTML-Inhalt, siehe Bildschirm. ")
    .replace(/`([^`]+)`/g, "$1") // inline code
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1") // images -> alt text
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, "$1") // links -> link text
    .replace(/^#{1,6}\s+/gm, "") // headings
    .replace(/^>\s?/gm, "") // blockquotes
    .replace(/(\*\*|__)(.*?)\1/g, "$2") // bold
    .replace(/(\*|_)(.*?)\1/g, "$2") // italics
    .replace(/~~(.*?)~~/g, "$1") // strikethrough
    .replace(/^\s*[-*+]\s+/gm, "") // unordered list markers
    .replace(/^\s*\d+\.\s+/gm, "") // ordered list markers
    .replace(/\|/g, " ") // table pipes
    .replace(/\n{2,}/g, ". ")
    .replace(/\n/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}
