import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Minus, Network, Plus, RotateCcw, Search, X } from "lucide-react";
import { useVoiceSettings, type VoiceBackdropColorMode, type VoiceBackdropSpeed } from "../../hooks/useVoiceSettings";
import { collectTags, colorLegend } from "./voice3d/graphInteraction";
import { useVoiceStage } from "./VoiceStage";

const SPEEDS: Array<{ value: VoiceBackdropSpeed; label: string }> = [
  { value: "pause", label: "Pause" },
  { value: "slow", label: "Langsam" },
  { value: "normal", label: "Normal" },
  { value: "fast", label: "Schnell" },
];
const COLORS: Array<{ value: VoiceBackdropColorMode; label: string }> = [
  { value: "status", label: "Status" },
  { value: "folder", label: "Ordner" },
  { value: "age", label: "Alter" },
];
const STATUSES = [
  { value: "", label: "Alle" },
  { value: "approved", label: "Freigegeben" },
  { value: "candidate", label: "Kandidaten" },
  { value: "rejected", label: "Abgelehnt" },
];

const OPEN_KEY = "ducki-voice-graph-controls-open";

/**
 * Collapsible control panel for the voice backdrop's wiki graph: search that flies to the
 * best match, spin speed, zoom/reset, status/tag filters and the colour coding.
 */
export function VoiceGraphControls() {
  const stage = useVoiceStage();
  const [open, setOpen] = useState(() => localStorage.getItem(OPEN_KEY) === "1");
  useEffect(() => { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); }, [open]);
  const speed = useVoiceSettings((state) => state.voiceBackdropSpeed);
  const setSpeed = useVoiceSettings((state) => state.setVoiceBackdropSpeed);
  const colorMode = useVoiceSettings((state) => state.voiceBackdropColor);
  const setColorMode = useVoiceSettings((state) => state.setVoiceBackdropColor);
  const ui = stage?.graphUi;
  const graph = ui?.graph ?? null;
  const tags = useMemo(() => collectTags(graph).slice(0, 40), [graph]);
  const legend = useMemo(() => colorLegend(graph, colorMode), [graph, colorMode]);

  // Typing flies to the best match after a short pause, so the graph doesn't whip around per key.
  const firstHit = ui?.searchHits[0];
  const flyTo = ui?.flyTo;
  const searching = Boolean(ui?.search.trim());
  const flyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (flyTimer.current) clearTimeout(flyTimer.current);
    if (!searching || firstHit === undefined || !flyTo) return;
    flyTimer.current = setTimeout(() => flyTo(firstHit), 350);
    return () => { if (flyTimer.current) clearTimeout(flyTimer.current); };
  }, [firstHit, flyTo, searching]);

  if (!stage || stage.mode !== "webgl" || !ui || !graph) return null;

  const filterActive = Boolean(ui.filter.status || ui.filter.tag);
  const pick = (index: number) => {
    ui.select(index);
    ui.flyTo(index);
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-slate-950/80 text-xs text-slate-300 shadow-xl backdrop-blur-md">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
        aria-expanded={open}
      >
        <Network className="h-4 w-4 text-sky-300" />
        <span className="flex-1 font-medium text-slate-200">Wiki-Graph</span>
        {(filterActive || searching) && <span className="rounded-full bg-sky-500/20 px-1.5 text-[10px] text-sky-200">Filter</span>}
        <ChevronDown className={`h-4 w-4 text-slate-500 transition ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="space-y-3 border-t border-white/5 px-3 pb-3 pt-2.5">
          <div>
            <div className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2 focus-within:border-sky-400/50">
              <Search className="h-3.5 w-3.5 shrink-0 text-slate-500" />
              <input
                value={ui.search}
                onChange={(event) => ui.setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && firstHit !== undefined) { pick(firstHit); ui.openNote(firstHit); }
                  if (event.key === "Escape") ui.setSearch("");
                }}
                placeholder="Notiz suchen…"
                className="h-7 min-w-0 flex-1 bg-transparent text-xs text-slate-100 outline-none placeholder:text-slate-500"
                aria-label="Wiki-Graph durchsuchen"
              />
              {ui.search && (
                <button type="button" onClick={() => ui.setSearch("")} className="text-slate-500 hover:text-slate-200" aria-label="Suche leeren">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {searching && (
              <ul className="mt-1 max-h-40 overflow-y-auto">
                {ui.searchHits.length === 0 && <li className="px-2 py-1 text-slate-500">Keine Treffer</li>}
                {ui.searchHits.map((index) => {
                  const node = graph.nodes[index]!;
                  return (
                    <li key={index}>
                      <button
                        type="button"
                        onClick={() => pick(index)}
                        className={`w-full truncate rounded px-2 py-1 text-left transition hover:bg-white/10 ${ui.selected === index ? "text-sky-200" : "text-slate-300"}`}
                        title={node.id}
                      >
                        {node.kind === "folder" ? "📁 " : ""}{node.title}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <Row label="Drehung">
            <Segmented options={SPEEDS} value={speed} onChange={setSpeed} />
          </Row>

          <Row label="Ansicht">
            <div className="flex gap-1">
              <IconButton label="Herauszoomen" onClick={() => ui.zoomBy(1 / 1.25)}><Minus className="h-3.5 w-3.5" /></IconButton>
              <IconButton label="Hineinzoomen" onClick={() => ui.zoomBy(1.25)}><Plus className="h-3.5 w-3.5" /></IconButton>
              <button
                type="button"
                onClick={() => { ui.resetView(); ui.select(null); }}
                className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-white/10 bg-white/5 text-[11px] transition hover:bg-white/10"
              >
                <RotateCcw className="h-3 w-3" />Zurücksetzen
              </button>
            </div>
          </Row>

          <Row label="Filter">
            <div className="flex gap-1">
              <select
                value={ui.filter.status ?? ""}
                onChange={(event) => ui.setFilter({ ...ui.filter, status: event.target.value || undefined })}
                className="h-7 min-w-0 flex-1 rounded-md border border-white/10 bg-slate-900 px-1 text-[11px] text-slate-200"
                aria-label="Nach Status filtern"
              >
                {STATUSES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <select
                value={ui.filter.tag ?? ""}
                onChange={(event) => ui.setFilter({ ...ui.filter, tag: event.target.value || undefined })}
                className="h-7 min-w-0 flex-1 rounded-md border border-white/10 bg-slate-900 px-1 text-[11px] text-slate-200"
                aria-label="Nach Tag filtern"
                disabled={tags.length === 0}
              >
                <option value="">Alle Tags</option>
                {tags.map(({ tag, count }) => <option key={tag} value={tag}>#{tag} ({count})</option>)}
              </select>
            </div>
          </Row>

          <Row label="Farben">
            <Segmented options={COLORS} value={colorMode} onChange={setColorMode} />
            <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-1">
              {legend.map((entry) => (
                <span key={entry.label} className="flex items-center gap-1 text-[10px] text-slate-400">
                  <span className="h-2 w-2 rounded-full" style={{ background: entry.color }} />
                  <span className="max-w-[6rem] truncate">{entry.label}</span>
                </span>
              ))}
            </div>
          </Row>

          <p className="text-[10px] leading-snug text-slate-500">
            Ziehen dreht · Mausrad zoomt · Klick öffnet · Doppelklick fliegt hin · Esc schließt
          </p>
        </div>
      )}
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1 text-[10px] uppercase tracking-wide text-slate-500">{label}</p>
      {children}
    </div>
  );
}

function Segmented<T extends string>({ options, value, onChange }: { options: Array<{ value: T; label: string }>; value: T; onChange: (value: T) => void }) {
  return (
    <div className="flex rounded-md border border-white/10 bg-white/5 p-0.5" role="radiogroup">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={`flex-1 rounded px-1 py-1 text-[11px] transition ${value === option.value ? "bg-sky-500/25 text-sky-100" : "text-slate-400 hover:text-slate-200"}`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className="flex h-7 w-7 items-center justify-center rounded-md border border-white/10 bg-white/5 transition hover:bg-white/10"
    >
      {children}
    </button>
  );
}
