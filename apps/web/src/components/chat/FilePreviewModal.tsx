import { useEffect, useMemo, useState } from "react";
import { Download, ExternalLink, Globe2, Loader2 } from "lucide-react";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { api } from "../../lib/api";
import { useUiStore } from "../../lib/uiStore";
import { MarkdownMessage, CopyButton } from "./MarkdownMessage";
import { SandboxedHtml } from "./SandboxedHtml";
import { splitTableRow } from "../../lib/markdownBlocks";

type Loaded = { path: string; size: number; isText: boolean; content?: string; contentBase64?: string };

const CODE_LANG: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript", json: "json", py: "python",
  rs: "rust", go: "go", java: "java", kt: "kotlin", cs: "csharp", php: "php", rb: "ruby", sh: "bash", ps1: "powershell",
  css: "css", scss: "scss", yml: "yaml", yaml: "yaml", toml: "toml", xml: "xml", sql: "sql", c: "c", cpp: "cpp", h: "c",
  vue: "markup", svelte: "markup", ini: "ini", dockerfile: "docker",
};
const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp" };

function extOf(path: string): string {
  const name = path.split("/").pop() ?? path;
  if (name.toLowerCase() === "dockerfile") return "dockerfile";
  return (name.includes(".") ? name.split(".").pop() ?? "" : "").toLowerCase();
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function CsvTable({ text }: { text: string }) {
  const rows = useMemo(() => {
    const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 500);
    const delimiter = (lines[0]?.split(";").length ?? 0) > (lines[0]?.split(",").length ?? 0) ? ";" : ",";
    return lines.map((line) => (delimiter === "," ? line.split(",") : splitTableRow(line.replaceAll(";", "|"))).map((c) => c.trim().replace(/^"|"$/g, "")));
  }, [text]);
  const [header, ...body] = rows;
  return (
    <div className="overflow-auto rounded-md border border-border">
      <table className="w-full border-collapse text-sm">
        <thead className="sticky top-0 bg-card"><tr>{header?.map((c, i) => <th key={i} className="border-b border-border px-3 py-1.5 text-left font-semibold">{c}</th>)}</tr></thead>
        <tbody>{body.map((row, r) => <tr key={r} className="even:bg-white/[0.03]">{row.map((c, i) => <td key={i} className="border-t border-border/60 px-3 py-1">{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function PreviewBody({ file }: { file: Loaded }) {
  const ext = extOf(file.path);
  const [showSource, setShowSource] = useState(false);
  if (IMAGE_MIME[ext] && (file.contentBase64 || file.content)) {
    const src = file.contentBase64 ? `data:${IMAGE_MIME[ext]};base64,${file.contentBase64}` : `data:${IMAGE_MIME[ext]};charset=utf-8,${encodeURIComponent(file.content ?? "")}`;
    return <img src={src} alt={file.path} className="mx-auto max-h-[70vh] max-w-full rounded-md" />;
  }
  if (ext === "pdf") return <iframe title={file.path} src={api.shared.viewUrl(file.path)} className="h-[70vh] w-full rounded-md border border-border" />;
  if (!file.isText || file.content === undefined) {
    return <p className="text-sm text-muted-foreground">Keine Textvorschau für diesen Dateityp ({formatSize(file.size)}). Nutze „Öffnen“ oder „Herunterladen“.</p>;
  }
  const text = file.content;
  const sourceToggle = (
    <button type="button" onClick={() => setShowSource((v) => !v)} className="mb-2 rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent">
      {showSource ? "Vorschau" : "Quelltext"}
    </button>
  );
  if ((ext === "md" || ext === "markdown") && !showSource) return <div>{sourceToggle}<div className="text-[15px] leading-relaxed"><MarkdownMessage content={text} /></div></div>;
  if ((ext === "html" || ext === "htm") && !showSource) return <div>{sourceToggle}<SandboxedHtml html={text} maxHeight={2000} /></div>;
  if (ext === "csv" && !showSource) return <div>{sourceToggle}<CsvTable text={text} /></div>;
  const language = ext === "md" || ext === "markdown" ? "markdown" : ext === "html" || ext === "htm" ? "html" : CODE_LANG[ext] ?? "text";
  return (
    <div>
      {["md", "markdown", "html", "htm", "csv"].includes(ext) && sourceToggle}
      <SyntaxHighlighter language={language} style={oneDark} showLineNumbers customStyle={{ margin: 0, borderRadius: 8, fontSize: "12px" }} wrapLongLines>
        {text}
      </SyntaxHighlighter>
    </div>
  );
}

/**
 * Global preview for files in the shared workspace (opened from tool chips, file chips and the
 * Shell tab via useUiStore.openFilePreview). Markdown, HTML (sandboxed), CSV, code, images and PDF.
 */
export function FilePreviewModal() {
  const preview = useUiStore((s) => s.filePreview);
  const close = useUiStore((s) => s.closeFilePreview);
  const openBrowserUrl = useUiStore((s) => s.openBrowserUrl);
  const [file, setFile] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!preview) return;
    let cancelled = false;
    setFile(null);
    setError(null);
    api.shared
      .readFile(preview.path)
      .then((result) => !cancelled && setFile(result))
      .catch((err: unknown) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [preview]);

  const path = preview?.path ?? "";
  return (
    <Dialog open={!!preview} onOpenChange={(open) => !open && close()}>
      <DialogContent className="flex max-h-[88vh] w-[min(64rem,94vw)] max-w-none flex-col gap-3">
        <DialogHeader>
          <DialogTitle className="truncate pr-8">{preview?.title ?? path.split("/").pop()}</DialogTitle>
          <DialogDescription className="truncate font-mono text-xs">{path}{file ? ` · ${formatSize(file.size)}` : ""}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2">
          {file?.content !== undefined && <CopyButton text={file.content} label="Inhalt kopieren" className="border border-border px-2 py-1 text-xs" />}
          <CopyButton text={path} label="Pfad kopieren" className="border border-border px-2 py-1 text-xs" />
          <button type="button" onClick={() => { openBrowserUrl(api.shared.pageUrl(path)); close(); }} className="flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"><Globe2 className="h-3 w-3" />Im Browser</button>
          <a href={api.shared.pageUrl(path)} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"><ExternalLink className="h-3 w-3" />Öffnen</a>
          <a href={api.shared.downloadUrl(path)} className="flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"><Download className="h-3 w-3" />Herunterladen</a>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {error ? <p className="text-sm text-destructive">Datei konnte nicht geladen werden: {error}</p>
            : !file ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Lade …</div>
            : <PreviewBody file={file} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
