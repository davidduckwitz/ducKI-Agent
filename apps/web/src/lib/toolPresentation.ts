import {
  BookOpen,
  Cloud,
  FileSearch,
  FilePen,
  FilePlus,
  FileX,
  FolderTree,
  GitBranch,
  Globe2,
  Link2,
  Monitor,
  Network,
  Puzzle,
  Sparkles,
  TerminalSquare,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type { ToolCallRecord } from "./store";

/** What a tool call is about, for choosing the chip's click behaviour. */
export type ToolKind = "browser" | "shell" | "file-write" | "file-read" | "wiki-note" | "wiki" | "web" | "other";

export interface ToolPresentation {
  kind: ToolKind;
  icon: LucideIcon;
  /** Short label, e.g. "Browser · goto". */
  title: string;
  /** Main detail line: URL, command, file name, query ... */
  detail?: string;
  /** Secondary line: exit code, size, result note. */
  meta?: string;
  /** Path inside the shared workspace (for preview/open), when the call touched a file. */
  sharedPath?: string;
  /** Absolute/agent path as reported by the tool. */
  path?: string;
  url?: string;
  browserSessionId?: string;
  /** Wiki note awaiting confirmation. */
  wikiNote?: { sourceFile: string; sharedPath?: string; title: string; autoApproveAt?: string };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function fileName(path: string): string {
  return path.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? path;
}

/** Maps an agent path to the shared-workspace-relative path the /shared API expects. */
export function toSharedPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const normalized = path.replaceAll("\\", "/");
  const marker = /(?:^|\/)shared-workspace\/(.+)$/i.exec(normalized);
  if (marker) return marker[1];
  if (!/^[a-z]:\//i.test(normalized) && !normalized.startsWith("/")) return normalized.replace(/^\.\//, "");
  return undefined;
}

function formatBytes(n: unknown): string | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  if (n < 1024) return `${n} Zeichen`;
  return `${(n / 1024).toFixed(1)} KB`;
}

const FILE_WRITE_ACTIONS = new Set(["write", "append", "edit", "edit_lines", "mkdir", "move", "copy"]);

export function presentToolCall(call: ToolCallRecord): ToolPresentation {
  const name = call.toolName.toLowerCase();
  const input = call.input ?? {};
  const data = (call.result?.data && typeof call.result.data === "object" ? call.result.data : {}) as Record<string, unknown>;
  const action = call.action ?? str(input["action"]);
  const summary = str(input["summary"]);

  if (name === "browser" || name.startsWith("browser_")) {
    const url = str(data["url"]) ?? str(input["url"]);
    return {
      kind: "browser",
      icon: Globe2,
      title: action ? `Browser · ${action}` : "Browser",
      detail: url ?? str(input["selector"]) ?? summary,
      meta: str(data["title"]),
      url,
      browserSessionId: str(data["sessionId"]) ?? str(input["sessionId"]) ?? call.tabId,
    };
  }

  if (name === "shell" || name === "terminal" || name === "bash" || name === "powershell") {
    const command = str(input["command"]) ?? str(input["cmd"]) ?? summary;
    const exit = data["exitCode"] ?? data["code"];
    return {
      kind: "shell",
      icon: TerminalSquare,
      title: action && action !== "run" ? `Shell · ${action}` : "Shell",
      detail: command,
      meta: typeof exit === "number" ? `Exit ${exit}` : call.status === "failed" ? call.result?.error : undefined,
    };
  }

  if (name === "filesystem" || name === "file" || name === "files") {
    const path = str(data["path"]) ?? str(input["path"]) ?? str(input["destination"]);
    const isWrite = action ? FILE_WRITE_ACTIONS.has(action) : false;
    const isDelete = action === "delete";
    return {
      kind: isWrite ? "file-write" : "file-read",
      icon: isDelete ? FileX : action === "write" ? FilePlus : isWrite ? FilePen : action === "list" || action === "glob" ? FolderTree : FileSearch,
      title: action === "write" ? "Datei erstellt" : action === "append" ? "Datei ergänzt" : action?.startsWith("edit") ? "Datei bearbeitet" : isDelete ? "Datei gelöscht" : `Dateien · ${action ?? "lesen"}`,
      detail: path ? fileName(path) : str(input["pattern"]) ?? summary,
      meta: formatBytes(input["contentLength"]) ?? path,
      path,
      sharedPath: isDelete ? undefined : str(data["sharedPath"]) ?? toSharedPath(path),
    };
  }

  if (name === "wiki") {
    if ((action === "create" || action === "update") && call.status === "completed" && str(data["sourceFile"])) {
      const title = str(data["title"]) ?? str(input["title"]) ?? "Wiki-Notiz";
      return {
        kind: "wiki-note",
        icon: BookOpen,
        title: action === "create" ? "Wiki-Notiz angelegt" : "Wiki-Notiz aktualisiert",
        detail: title,
        meta: str(input["folder"]),
        sharedPath: str(data["sharedPath"]),
        wikiNote: { sourceFile: str(data["sourceFile"]) ?? "", sharedPath: str(data["sharedPath"]), title, autoApproveAt: str(data["autoApproveAt"]) },
      };
    }
    return { kind: "wiki", icon: BookOpen, title: action ? `Wiki · ${action}` : "Wiki", detail: str(input["title"]) ?? str(input["query"]) ?? str(input["sourceFile"]) ?? summary };
  }

  if (name === "http" || name === "fetch" || name === "web_fetch") {
    const url = str(input["url"]);
    return { kind: "web", icon: Link2, title: `HTTP · ${str(input["method"]) ?? "GET"}`, detail: url ?? summary, meta: typeof data["status"] === "number" ? `Status ${data["status"]}` : undefined, url };
  }

  const generic: Record<string, LucideIcon> = { git: GitBranch, weather: Cloud, screen_share: Monitor, memory: Sparkles, mcp: Network, skills: Puzzle, skill: Puzzle };
  return {
    kind: "other",
    icon: generic[name] ?? Wrench,
    title: action ? `${call.toolName} · ${action}` : call.toolName,
    detail: summary,
  };
}
