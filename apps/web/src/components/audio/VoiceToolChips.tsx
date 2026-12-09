import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Loader2, Trash2, X } from "lucide-react";
import { useAppStore, type ToolCallRecord } from "../../lib/store";
import { useUiStore } from "../../lib/uiStore";
import { api } from "../../lib/api";
import { presentToolCall, type ToolPresentation } from "../../lib/toolPresentation";
import { toastManager as toast } from "../../lib/toast";
import { groupToolCalls } from "./voiceToolChipGroups";

const MAX_CHIPS = 6;
const WIKI_CONFIRM_MS = 10_000;

/** Decisions survive chip remounts (tab switches) for the lifetime of the page. */
const wikiDecisions = new Map<string, "approved" | "rejected">();
/** Chips the user closed - kept for the page lifetime so they don't reappear on remount. */
const dismissedChips = new Set<string>();

function WikiNoteActions({ call, view }: { call: ToolCallRecord; view: ToolPresentation }) {
  const note = view.wikiNote!;
  const deadline = Date.parse(note.autoApproveAt ?? "") || Date.parse(call.completedAt ?? call.timestamp) + WIKI_CONFIRM_MS;
  const [decision, setDecision] = useState(wikiDecisions.get(note.sourceFile));
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (decision) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      // The server approves on its own after 10 s; mirror that here without another request.
      if (t >= deadline) {
        wikiDecisions.set(note.sourceFile, "approved");
        setDecision("approved");
      }
    }, 250);
    return () => clearInterval(timer);
  }, [decision, deadline, note.sourceFile]);

  const decide = async (choice: "approve" | "reject") => {
    setBusy(true);
    try {
      await api.wiki.decideAgentNote(note.sourceFile, choice);
      const result = choice === "approve" ? "approved" : "rejected";
      wikiDecisions.set(note.sourceFile, result);
      setDecision(result);
    } catch (error) {
      toast.error(`Wiki-Notiz: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  if (decision) {
    return <span className={`text-[11px] ${decision === "approved" ? "text-emerald-300" : "text-red-300"}`}>{decision === "approved" ? "Im Wiki gespeichert" : "Verworfen"}</span>;
  }
  const remaining = Math.max(0, deadline - now);
  return (
    <div className="mt-1.5 flex flex-col gap-1.5" onClick={(e) => e.stopPropagation()}>
      <div className="h-1 overflow-hidden rounded-full bg-white/10">
        <div className="h-full bg-amber-400/80 transition-[width] duration-200 ease-linear" style={{ width: `${(remaining / WIKI_CONFIRM_MS) * 100}%` }} />
      </div>
      <div className="flex gap-1.5">
        <button type="button" disabled={busy} onClick={() => void decide("approve")} className="flex flex-1 items-center justify-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/60 px-2 py-1 text-[11px] text-emerald-200 hover:bg-emerald-900/70">
          <Check className="h-3 w-3" />Behalten
        </button>
        <button type="button" disabled={busy} onClick={() => void decide("reject")} className="flex flex-1 items-center justify-center gap-1 rounded-md border border-red-500/40 bg-red-950/60 px-2 py-1 text-[11px] text-red-200 hover:bg-red-900/70">
          <Trash2 className="h-3 w-3" />Verwerfen · {Math.ceil(remaining / 1000)}s
        </button>
      </div>
    </div>
  );
}

function ToolChip({ call, count = 1, onDismiss }: { call: ToolCallRecord; count?: number; onDismiss: () => void }) {
  const view = presentToolCall(call);
  const Icon = view.icon;
  const ui = useUiStore.getState;
  const running = call.status === "executing";
  const failed = call.status === "failed";

  const onClick = () => {
    if (view.kind === "browser") ui().focusBrowserSession(view.browserSessionId);
    else if (view.kind === "shell") ui().focusShellEntry(call.id);
    else if (view.sharedPath) ui().openFilePreview(view.sharedPath, view.wikiNote?.title);
    else if (view.url) ui().openBrowserUrl(view.url);
  };
  const clickable = view.kind === "browser" || view.kind === "shell" || !!view.sharedPath || !!view.url;
  const actionHint = view.kind === "browser" ? "Im Browser-Tab verfolgen" : view.kind === "shell" ? "Im Shell-Tab ansehen" : view.sharedPath ? "Vorschau öffnen" : view.url ? "Im Browser öffnen" : undefined;

  return (
    <div
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      title={actionHint}
      onClick={clickable ? onClick : undefined}
      onKeyDown={(e) => clickable && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onClick())}
      className={`group w-full rounded-xl border px-3 py-2 text-left shadow-lg backdrop-blur-md transition animate-in fade-in slide-in-from-right-4 ${
        failed ? "border-red-500/50 bg-red-950/95" : view.kind === "wiki-note" ? "border-amber-400/50 bg-amber-950/95" : running ? "border-indigo-400/60 bg-indigo-950/95" : "border-white/15 bg-slate-900/95"
      } ${clickable ? "cursor-pointer hover:border-indigo-300/60" : ""}`}
    >
      <div className="flex items-center gap-2">
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${failed ? "bg-red-500/20 text-red-300" : running ? "bg-indigo-500/25 text-indigo-200" : "bg-white/10 text-slate-200"}`}>
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400">
            <span className="truncate">{view.title}</span>
            {count > 1 && <span className="shrink-0 rounded bg-white/10 px-1 text-[10px] normal-case tracking-normal text-slate-300" title={`${count} Änderungen an dieser Datei`}>{count}×</span>}
            {running ? <Loader2 className="h-3 w-3 shrink-0 animate-spin text-indigo-300" /> : failed ? <X className="h-3 w-3 shrink-0 text-red-300" /> : <Check className="h-3 w-3 shrink-0 text-emerald-300" />}
          </div>
          {view.detail && <div className={`truncate text-[13px] text-slate-100 ${view.kind === "shell" ? "font-mono text-[12px]" : ""}`} title={view.detail}>{view.detail}</div>}
          {(failed ? call.result?.error : view.meta) && <div className="truncate text-[11px] text-slate-400" title={failed ? call.result?.error : view.meta}>{failed ? call.result?.error : view.meta}</div>}
        </div>
        {clickable && <ChevronRight className="h-4 w-4 shrink-0 text-slate-500 transition group-hover:translate-x-0.5 group-hover:text-slate-300" />}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onDismiss(); }}
          onKeyDown={(e) => e.stopPropagation()}
          title={view.kind === "wiki-note" ? "Schließen (Notiz wird nach 10 s automatisch behalten)" : "Schließen"}
          aria-label="Chip schließen"
          className="-mr-1 shrink-0 self-start rounded p-0.5 text-slate-500 transition hover:bg-white/10 hover:text-slate-200"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      {view.kind === "wiki-note" && <WikiNoteActions call={call} view={view} />}
    </div>
  );
}

/**
 * Right-edge stack of the agent's recent tool calls in the voice workspace: icon, action, the
 * concrete target (URL, command, file) and a click-through to where it can be followed (browser
 * session / Shell tab in the sidebar, file preview). Wiki notes the agent wrote get a
 * keep/discard choice that defaults to "keep" after 10 seconds.
 */
export function VoiceToolChips() {
  const toolCalls = useAppStore((s) => s.toolCalls);
  const followedBrowserCalls = useRef(new Set<string>());
  const [, setDismissVersion] = useState(0);
  const visible = groupToolCalls(toolCalls.filter((c) => !dismissedChips.has(c.id))).slice(-MAX_CHIPS).reverse();
  const dismiss = (ids: string[]) => {
    ids.forEach((id) => dismissedChips.add(id));
    setDismissVersion((v) => v + 1);
  };

  // Follow the agent's browser live: the first time a browser call shows up, bring the sidebar's
  // Browser tab to the front on the agent's session.
  useEffect(() => {
    const latest = [...toolCalls].reverse().find((c) => presentToolCall(c).kind === "browser");
    if (!latest || followedBrowserCalls.current.has(latest.id)) return;
    followedBrowserCalls.current.add(latest.id);
    if (latest.status === "executing" || Date.now() - Date.parse(latest.timestamp) < 15_000) {
      useUiStore.getState().focusBrowserSession(presentToolCall(latest).browserSessionId);
    }
  }, [toolCalls]);

  if (visible.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-2" aria-live="polite" aria-label="Werkzeuge des Agenten">
      {visible.length > 1 && (
        <button type="button" onClick={() => dismiss(toolCalls.map((c) => c.id))} className="self-end rounded px-2 py-0.5 text-[11px] text-slate-500 transition hover:bg-white/10 hover:text-slate-200">
          Alle schließen
        </button>
      )}
      {visible.map((group) => <ToolChip key={group.key} call={group.call} count={group.ids.length} onDismiss={() => dismiss(group.ids)} />)}
    </div>
  );
}
