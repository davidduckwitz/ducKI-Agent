/**
 * Block-level parsing for the prose segments of chat markdown (fenced code is split off
 * beforehand by splitMarkdownSegments). Kept dependency-free and line based so that a message
 * that is still streaming renders the same blocks as the finished one - a half-received table
 * simply has fewer rows.
 */
export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "bullet"; text: string; checked?: boolean; indent: number }
  | { type: "numbered"; number: string; text: string; indent: number }
  | { type: "quote"; text: string }
  | { type: "table"; header: string[]; align: Array<"left" | "center" | "right" | null>; rows: string[][] }
  | { type: "html"; html: string }
  | { type: "rule" }
  | { type: "blank" }
  | { type: "paragraph"; text: string };

const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const HTML_BLOCK_START_RE = /^\s*<(table|div|section|article|details|figure|svg|ul|ol|p|h[1-6]|blockquote|dl|pre|form)\b[^>]*>/i;

export function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseAlign(divider: string): Array<"left" | "center" | "right" | null> {
  return splitTableRow(divider).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return null;
  });
}

export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").split("\n");
  const blocks: MarkdownBlock[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // GFM table: header row + divider row, then rows while lines still contain a pipe.
    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && TABLE_DIVIDER_RE.test(next)) {
      const header = splitTableRow(line);
      const align = parseAlign(next);
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && (lines[j] ?? "").includes("|") && (lines[j] ?? "").trim().length > 0) {
        const cells = splitTableRow(lines[j] ?? "");
        while (cells.length < header.length) cells.push("");
        rows.push(cells.slice(0, header.length));
        j += 1;
      }
      blocks.push({ type: "table", header, align, rows });
      i = j - 1;
      continue;
    }

    // Raw HTML block (agent answered with markup): collect until a blank line.
    if (HTML_BLOCK_START_RE.test(line)) {
      const collected = [line];
      let j = i + 1;
      while (j < lines.length && (lines[j] ?? "").trim().length > 0) {
        collected.push(lines[j] ?? "");
        j += 1;
      }
      blocks.push({ type: "html", html: collected.join("\n") });
      i = j - 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: "rule" });
      continue;
    }

    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (task) {
      blocks.push({ type: "bullet", text: task[3] ?? "", checked: (task[2] ?? " ").toLowerCase() === "x", indent: Math.floor((task[1]?.length ?? 0) / 2) });
      continue;
    }

    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      blocks.push({ type: "bullet", text: bullet[2] ?? "", indent: Math.floor((bullet[1]?.length ?? 0) / 2) });
      continue;
    }

    const numbered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      blocks.push({ type: "numbered", number: numbered[2] ?? "1", text: numbered[3] ?? "", indent: Math.floor((numbered[1]?.length ?? 0) / 2) });
      continue;
    }

    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      const prev = blocks[blocks.length - 1];
      if (prev?.type === "quote") prev.text += `\n${quote[1] ?? ""}`;
      else blocks.push({ type: "quote", text: quote[1] ?? "" });
      continue;
    }

    if (line.trim().length === 0) {
      blocks.push({ type: "blank" });
      continue;
    }

    blocks.push({ type: "paragraph", text: line });
  }

  return blocks;
}

/** Table as tab-separated text (pastes into Excel/Sheets as cells). */
export function tableToTsv(header: string[], rows: string[][]): string {
  const strip = (cell: string) => cell.replace(/\*\*|`/g, "").replace(/\t/g, " ");
  return [header, ...rows].map((row) => row.map(strip).join("\t")).join("\n");
}

/** Table back to GFM markdown. */
export function tableToMarkdown(header: string[], rows: string[][]): string {
  const esc = (cell: string) => cell.replace(/\|/g, "\\|");
  return [
    `| ${header.map(esc).join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(esc).join(" | ")} |`),
  ].join("\n");
}
