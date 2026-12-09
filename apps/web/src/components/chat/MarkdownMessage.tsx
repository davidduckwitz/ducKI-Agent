import { Check, Copy } from "lucide-react";
import { useState, useMemo } from "react";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";
import { splitMarkdownSegments } from "../../lib/markdownSegments";
import { parseMarkdownBlocks, tableToMarkdown, tableToTsv } from "../../lib/markdownBlocks";
import { FileLinkChip } from "./FileLinkChip";
import { SandboxedHtml } from "./SandboxedHtml";

/**
 * Minimal markdown renderer for chat messages.
 *
 * Chat bubbles rendered agent output as raw `whitespace-pre-wrap` text, so a coding
 * agent's answer arrived as an undifferentiated wall in which fenced code blocks, their
 * language and their indentation were indistinguishable from prose. This handles the
 * subset that actually shows up in agent replies - fenced code, inline code, headings,
 * bullets/task lists, tables (with copy as TSV/markdown), quotes, links, emphasis and HTML
 * (rendered in a script-less sandboxed iframe) - deliberately without a markdown/AST
 * dependency, so streaming partial text and the shared-workspace file chips keep working.
 */

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="group relative my-2 overflow-hidden rounded-lg border border-border bg-[#282c34]">
      <div className="flex items-center justify-between border-b border-border px-3 py-1">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{language}</span>
        <button
          onClick={copy}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-white/10 hover:text-foreground"
          title="Code kopieren"
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
          {copied ? "Kopiert" : "Kopieren"}
        </button>
      </div>
      <SyntaxHighlighter
        language={language}
        style={oneDark}
        customStyle={{ margin: 0, background: "transparent", fontSize: "12px", padding: "0.75rem" }}
        wrapLongLines={false}
      >
        {code.replace(/\n$/, "")}
      </SyntaxHighlighter>
    </div>
  );
}

// Matches how the agent addresses the shared workspace in its own text (see filesystem.ts'
// "Normal agent" path convention): an optional "./" or leading "/" followed by "shared-workspace/"
// and the path inside it. Captured outside backticks too, since the agent doesn't always wrap
// paths in code spans.
const WORKSPACE_PATH_RE = /^(?:\.\/)?\/?shared-workspace\/([A-Za-z0-9_\-./]+)$/;
const TRAILING_PUNCTUATION_RE = /^(.*?)([.,;:!?)]+)$/;

function parseWorkspacePath(text: string): string | null {
  const match = WORKSPACE_PATH_RE.exec(text);
  return match ? (match[1] ?? null) : null;
}

/** Splits off trailing sentence punctuation (".", "," etc.) so "...index.html." doesn't turn the
 *  closing period into part of the linked path. */
function splitTrailingPunctuation(text: string): [string, string] {
  const match = TRAILING_PUNCTUATION_RE.exec(text);
  return match ? [match[1] ?? "", match[2] ?? ""] : [text, ""];
}

/** Inline formatting: `code`, **bold**, and shared-workspace file paths (rendered as an
 *  actionable chip, see FileLinkChip). Applied per line so a stray marker cannot swallow the
 *  rest of the message. */
function renderInline(text: string, keyPrefix: string) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|(?<![\w*])\*[^*\s][^*\n]*?\*(?![\w*])|https?:\/\/[^\s<>()]+[^\s<>().,;:!?]|(?:\.\/)?\/?shared-workspace\/[A-Za-z0-9_\-./]+)/g);
  return parts.map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const inner = part.slice(1, -1);
      const relPath = parseWorkspacePath(inner);
      if (relPath) {
        return <FileLinkChip key={key} rawText={inner} relPath={relPath} />;
      }
      return (
        <code key={key} className="rounded bg-black/40 px-1 py-0.5 font-mono text-[0.85em] text-amber-200">
          {inner}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={key} className="font-semibold">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      return <s key={key} className="text-muted-foreground">{part.slice(2, -2)}</s>;
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    if (link) {
      const href = link[2] ?? "";
      const rel = parseWorkspacePath(href);
      if (rel) return <FileLinkChip key={key} rawText={link[1] ?? href} relPath={rel} />;
      if (!/^https?:\/\//i.test(href)) return <span key={key}>{link[1]}</span>;
      return (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 hover:opacity-80">
          {link[1]}
        </a>
      );
    }
    if (/^https?:\/\//i.test(part)) {
      return (
        <a key={key} href={part} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline underline-offset-2 hover:opacity-80">
          {part}
        </a>
      );
    }
    if (part.length > 2 && part.startsWith("*") && part.endsWith("*") && !part.startsWith("**")) {
      return <em key={key}>{part.slice(1, -1)}</em>;
    }
    const [corePart, trailing] = splitTrailingPunctuation(part);
    const relPath = parseWorkspacePath(corePart);
    if (relPath) {
      return (
        <span key={key}>
          <FileLinkChip rawText={corePart} relPath={relPath} />
          {trailing}
        </span>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

export function CopyButton({ text, label = "Kopieren", className = "" }: { text: string | (() => string); label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        void navigator.clipboard.writeText(typeof text === "function" ? text() : text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
      className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-white/10 hover:text-foreground ${className}`}
      title={label}
    >
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {copied ? "Kopiert" : label}
    </button>
  );
}

function TableBlock({ header, align, rows, keyPrefix }: { header: string[]; align: Array<"left" | "center" | "right" | null>; rows: string[][]; keyPrefix: string }) {
  const alignClass = (index: number) => (align[index] === "right" ? "text-right" : align[index] === "center" ? "text-center" : "text-left");
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border">
      <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-1">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Tabelle · {rows.length} {rows.length === 1 ? "Zeile" : "Zeilen"}</span>
        <span className="flex gap-1">
          <CopyButton text={() => tableToTsv(header, rows)} label="Für Excel" />
          <CopyButton text={() => tableToMarkdown(header, rows)} label="Markdown" />
        </span>
      </div>
      <div className="max-h-[28rem] overflow-auto">
        <table className="w-full border-collapse text-[0.92em]">
          <thead className="sticky top-0 bg-card">
            <tr>
              {header.map((cell, index) => (
                <th key={index} className={`border-b border-border px-3 py-1.5 font-semibold ${alignClass(index)}`}>
                  {renderInline(cell, `${keyPrefix}-h${index}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r} className="even:bg-white/[0.03]">
                {row.map((cell, c) => (
                  <td key={c} className={`border-t border-border/60 px-3 py-1.5 align-top ${alignClass(c)}`}>
                    {renderInline(cell, `${keyPrefix}-r${r}c${c}`)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function HtmlBlock({ html, initialCode = false }: { html: string; initialCode?: boolean }) {
  const [showCode, setShowCode] = useState(initialCode);
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border">
      <div className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-1">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">HTML</span>
        <span className="flex gap-1">
          <button type="button" onClick={() => setShowCode((v) => !v)} className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-white/10 hover:text-foreground">
            {showCode ? "Vorschau" : "Code"}
          </button>
          <CopyButton text={html} />
        </span>
      </div>
      {showCode ? (
        <SyntaxHighlighter language="html" style={oneDark} customStyle={{ margin: 0, background: "#282c34", fontSize: "12px", padding: "0.75rem" }}>
          {html}
        </SyntaxHighlighter>
      ) : (
        <div className="p-2"><SandboxedHtml html={html} /></div>
      )}
    </div>
  );
}

function TextSegment({ content, keyPrefix }: { content: string; keyPrefix: string }) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);

  return (
    <>
      {blocks.map((block, index) => {
        const key = `${keyPrefix}-b${index}`;
        switch (block.type) {
          case "heading":
            return (
              <div
                key={key}
                className={`mb-1 mt-3 font-semibold first:mt-0 ${block.level === 1 ? "text-[1.25em]" : block.level === 2 ? "text-[1.12em]" : "text-[1em]"}`}
              >
                {renderInline(block.text, key)}
              </div>
            );
          case "bullet":
            return (
              <div key={key} className="flex gap-2" style={{ paddingLeft: `${0.25 + block.indent * 1.1}rem` }}>
                <span className="select-none text-muted-foreground">{block.checked === undefined ? "•" : block.checked ? "☑" : "☐"}</span>
                <span className={`min-w-0 flex-1 ${block.checked ? "text-muted-foreground line-through" : ""}`}>{renderInline(block.text, key)}</span>
              </div>
            );
          case "numbered":
            return (
              <div key={key} className="flex gap-2" style={{ paddingLeft: `${0.25 + block.indent * 1.1}rem` }}>
                <span className="select-none text-muted-foreground">{block.number}.</span>
                <span className="min-w-0 flex-1">{renderInline(block.text, key)}</span>
              </div>
            );
          case "quote":
            return (
              <div key={key} className="my-1 border-l-2 border-primary/50 pl-3 italic text-muted-foreground">
                {block.text.split("\n").map((line, i) => <div key={i}>{renderInline(line, `${key}-${i}`)}</div>)}
              </div>
            );
          case "table":
            return <TableBlock key={key} header={block.header} align={block.align} rows={block.rows} keyPrefix={key} />;
          case "html":
            return <HtmlBlock key={key} html={block.html} />;
          case "rule":
            return <hr key={key} className="my-3 border-border" />;
          case "blank":
            return <div key={key} className="h-2" />;
          default:
            return <div key={key}>{renderInline(block.text, key)}</div>;
        }
      })}
    </>
  );
}

export function MarkdownMessage({ content }: { content: string }) {
  // Memoize markdown parsing to prevent re-parsing on every re-render during streaming.
  // This fixes issues where incomplete/unterminated code blocks appear broken until refresh.
  const segments = useMemo(() => splitMarkdownSegments(content), [content]);

  return (
    <div className="min-w-0 break-words">
      {segments.map((segment, index) =>
        segment.type === "code" && /^(html|htm|xhtml)$/i.test(segment.language ?? "") ? (
          <HtmlBlock key={index} html={segment.content} initialCode />
        ) : segment.type === "code" ? (
          <CodeBlock key={index} code={segment.content} language={segment.language ?? "text"} />
        ) : (
          <TextSegment key={index} content={segment.content} keyPrefix={`s${index}`} />
        )
      )}
    </div>
  );
}
