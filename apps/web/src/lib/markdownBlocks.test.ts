import { describe, expect, it } from "vitest";
import { parseMarkdownBlocks, splitTableRow, tableToMarkdown, tableToTsv } from "./markdownBlocks";
import { sanitizeHtmlForPreview } from "../components/chat/SandboxedHtml";

describe("parseMarkdownBlocks", () => {
  it("parses a GFM table with alignment and pads short rows", () => {
    const blocks = parseMarkdownBlocks("Intro\n\n| Name | Preis |\n|:--|--:|\n| A | 1 € |\n| B |\n\nDanach");
    const table = blocks.find((b) => b.type === "table");
    expect(table).toEqual({ type: "table", header: ["Name", "Preis"], align: ["left", "right"], rows: [["A", "1 €"], ["B", ""]] });
    expect(blocks.at(-1)).toEqual({ type: "paragraph", text: "Danach" });
  });

  it("does not treat a lone pipe line as a table", () => {
    expect(parseMarkdownBlocks("a | b").map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("recognises task lists, nesting, quotes, rules and raw html", () => {
    const blocks = parseMarkdownBlocks("- [x] fertig\n  - sub\n> zitat\n> zwei\n---\n<table><tr><td>1</td></tr>\n</table>");
    expect(blocks[0]).toEqual({ type: "bullet", text: "fertig", checked: true, indent: 0 });
    expect(blocks[1]).toEqual({ type: "bullet", text: "sub", indent: 1 });
    expect(blocks[2]).toEqual({ type: "quote", text: "zitat\nzwei" });
    expect(blocks[3]).toEqual({ type: "rule" });
    expect(blocks[4]).toEqual({ type: "html", html: "<table><tr><td>1</td></tr>\n</table>" });
  });
});

describe("table helpers", () => {
  it("handles escaped pipes", () => {
    expect(splitTableRow(String.raw`| a \| b | c |`)).toEqual(["a | b", "c"]);
  });
  it("exports TSV and markdown", () => {
    expect(tableToTsv(["A", "B"], [["**1**", "`2`"]])).toBe("A\tB\n1\t2");
    expect(tableToMarkdown(["A"], [["x|y"]])).toBe(["| A |", "| --- |", String.raw`| x\|y |`].join("\n"));
  });
});

describe("sanitizeHtmlForPreview", () => {
  it("removes scripts, handlers and javascript urls", () => {
    const out = sanitizeHtmlForPreview('<div onclick="x()">a</div><script>alert(1)</script><a href="javascript:alert(1)">l</a>');
    expect(out).toBe('<div>a</div><a href="#">l</a>');
  });
});
