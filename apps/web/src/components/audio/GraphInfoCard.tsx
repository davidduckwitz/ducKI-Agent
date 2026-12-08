import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Crosshair, FileText, Folder, MessageCircleQuestion, Network, X } from "lucide-react";
import { api } from "../../lib/api";
import { folderOf, formatAge, neighborsOf, notesInFolder } from "./voice3d/graphInteraction";
import type { VoiceGraphUi } from "./VoiceStage";

const STATUS_LABEL: Record<string, { label: string; className: string }> = {
  approved: { label: "freigegeben", className: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200" },
  candidate: { label: "Kandidat", className: "border-amber-400/40 bg-amber-500/15 text-amber-200" },
  rejected: { label: "abgelehnt", className: "border-red-400/40 bg-red-500/15 text-red-200" },
  error: { label: "Fehler", className: "border-red-400/40 bg-red-500/15 text-red-200" },
};

/**
 * Info card next to a wiki node in the voice backdrop. Hover shows it read-only; for the
 * selected note it becomes interactive with actions (open, fly to, show links, ask agent).
 * Positioned by the WebGL stage (transform on the parent anchor every frame).
 */
export function GraphInfoCard({ index, interactive, ui }: { index: number; interactive: boolean; ui: VoiceGraphUi }) {
  const graph = ui.graph!;
  const node = graph.nodes[index]!;
  const isFolder = node.kind === "folder";
  const isRoot = index === graph.rootIndex;

  // Teasers come with the graph only in the "titles + notes" label mode; otherwise the
  // card asks for them once (cached) while it is open.
  const previewQuery = useQuery({
    queryKey: ["wiki", "graph", { previews: true }],
    queryFn: () => api.wiki.graph({ previews: true }),
    staleTime: 60000,
    enabled: !node.preview && !isFolder,
  });
  const preview = node.preview ?? previewQuery.data?.nodes.find((entry) => entry.id === node.id)?.preview;

  const neighbors = useMemo(() => neighborsOf(graph, index).filter((other) => other !== graph.rootIndex), [graph, index]);
  const folderNotes = useMemo(() => (isFolder ? notesInFolder(graph, index) : []), [graph, index, isFolder]);
  const related = (isFolder ? folderNotes : neighbors)
    .filter((other) => graph.nodes[other]?.kind !== "folder")
    .slice(0, 6);
  const status = STATUS_LABEL[node.status];
  const age = formatAge(node.updatedAt);
  const folder = isFolder ? "" : folderOf(node.id);

  return (
    <div
      className={`absolute top-3 w-72 rounded-xl border bg-slate-950/95 p-3 text-left shadow-2xl backdrop-blur-md transition-colors
        left-4 group-data-[side=left]:left-auto group-data-[side=left]:right-4
        ${interactive ? "pointer-events-auto border-sky-400/40" : "pointer-events-none border-white/15"}`}
      role={interactive ? "dialog" : "tooltip"}
      aria-label={`Wiki: ${node.title}`}
    >
      <div className="flex items-start gap-2">
        {isFolder ? <Folder className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" /> : <FileText className="mt-0.5 h-4 w-4 shrink-0 text-sky-300" />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-slate-100" title={node.title}>{isRoot ? "index.md" : node.title}</p>
          <p className="truncate text-[11px] text-slate-500" title={node.id}>{isFolder ? `Ordner · ${folderNotes.length} Notizen` : folder || "Wiki-Wurzel"}</p>
        </div>
        {interactive && (
          <button type="button" onClick={() => ui.select(null)} className="rounded p-0.5 text-slate-500 transition hover:bg-white/10 hover:text-slate-200" aria-label="Infokarte schließen">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
        {!isFolder && status && <span className={`rounded-full border px-1.5 py-0.5 ${status.className}`}>{status.label}</span>}
        <span className="rounded-full border border-white/10 bg-white/5 px-1.5 py-0.5 text-slate-300">{node.degree} Verknüpfungen</span>
        {age && <span className="rounded-full border border-white/10 bg-white/5 px-1.5 py-0.5 text-slate-400">geändert {age}</span>}
      </div>

      {node.tags.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {node.tags.slice(0, 6).map((tag) => (
            <span key={tag} className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-200">#{tag}</span>
          ))}
        </div>
      )}

      {preview && <p className="mt-2 line-clamp-4 text-xs leading-snug text-slate-300">{preview}</p>}

      {related.length > 0 && (
        <div className="mt-2 border-t border-white/5 pt-2">
          <p className="mb-1 text-[10px] uppercase tracking-wide text-slate-500">{isFolder ? "Notizen" : "Verknüpft mit"}</p>
          <div className="flex flex-wrap gap-1">
            {related.map((other) => {
              const title = graph.nodes[other]!.title;
              return interactive ? (
                <button
                  key={other}
                  type="button"
                  onClick={() => { ui.select(other); ui.flyTo(other); }}
                  className="max-w-[8.5rem] truncate rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-300 transition hover:border-sky-400/40 hover:text-sky-100"
                  title={title}
                >
                  {title}
                </button>
              ) : (
                <span key={other} className="max-w-[8.5rem] truncate rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">{title}</span>
              );
            })}
          </div>
        </div>
      )}

      {interactive ? (
        <div className="mt-2.5 grid grid-cols-2 gap-1.5">
          {!isFolder && (
            <CardButton icon={<FileText className="h-3.5 w-3.5" />} label="Öffnen" onClick={() => ui.openNote(index)} />
          )}
          <CardButton icon={<Crosshair className="h-3.5 w-3.5" />} label="Hinfliegen" onClick={() => ui.flyTo(index)} />
          <CardButton icon={<Network className="h-3.5 w-3.5" />} label="Verknüpfte zeigen" onClick={() => ui.strikeNeighbors(index)} />
          <CardButton icon={<MessageCircleQuestion className="h-3.5 w-3.5" />} label="Agent fragen" onClick={() => ui.askAgent(index)} accent />
        </div>
      ) : (
        <p className="mt-2 text-[10px] text-slate-500">{isFolder ? "Klick: Ordner hervorheben" : "Klick: öffnen"} · Doppelklick: hinfliegen</p>
      )}
    </div>
  );
}

function CardButton({ icon, label, onClick, accent }: { icon: React.ReactNode; label: string; onClick: () => void; accent?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
        accent
          ? "border-indigo-400/40 bg-indigo-500/20 text-indigo-100 hover:bg-indigo-500/30"
          : "border-white/10 bg-white/5 text-slate-200 hover:bg-white/10"
      }`}
    >
      {icon}{label}
    </button>
  );
}
