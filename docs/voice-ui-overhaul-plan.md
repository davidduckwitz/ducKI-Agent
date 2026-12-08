# Voice-Modus UI – Umsetzungsplan (Release 1.0.25)

Stand: 2026-12-08 · Basis: `main` @ 2e18d0d (+ uncommitteter Versions-Bump auf 1.0.24)

## Ausgangslage (Befund)

| Bereich | Ist-Zustand | Datei |
|---|---|---|
| Voice-Tab | Orb + `ToolActivityBubble` + `ReplyBubble` + `ScreenSharePanel` mittig untereinander, `ChatContainer hideTranscript` darunter | `apps/web/src/components/audio/AudioWorkspace.tsx` |
| Tool-Anzeige | Eine Pille „Nutzt X“, nur Browser-URL als Extra, verschwindet nach 2,5 s | `audio/ToolActivityBubble.tsx` |
| Agent-Antwort | `text-sm`, `max-w-md`, `max-h-32`, Markdown wird **entfernt** (`stripMarkdownForSpeech`) | `audio/ReplyBubble.tsx` |
| Rechte Sidebar | Tabs Apps / Browser / Terminal; Browser hat Live-Frame + Activity-Timeline (`browserActivityStore`); Terminal zeigt **nur manuelle** Eingaben | `layout/AppToolSidebar.tsx` |
| Datei-Chips | `FileLinkChip` (Hover-Menü, `api.shared.viewUrl`/`api.shared.read`) – nur im normalen Chat | `chat/FileLinkChip.tsx`, `lib/api.ts:827` |
| Markdown | Eigener Mini-Renderer: Code, Inline-Code, Headings, Bullets, Bold – **keine Tabellen, kein HTML** | `chat/MarkdownMessage.tsx` |
| LLM-Wiki | Tool `wiki` nur lesend (`search/get/status/links/expand`); Ingest liest Frontmatter `tags`, `[[Wikilinks]]`; Root = `WIKI_SHARED_SOURCE_PATH` (Default `llm-wiki`) | `apps/server/src/lib/wiki-tool.ts`, `llm-wiki-service.ts` |
| Tool-Daten | `ToolCallRecord` (toolName, action, input, status, result) im `useAppStore` – reicht für alle Chips | `apps/web/src/lib/store.ts:141` |

## Phase 1 – Layout umbauen (Voice-Tab)

Ziel: Antwort groß in der Mitte, Screen-Share schmal links, Eingabe unten, Tool-Chips rechts.

```
┌──────────┬───────────────────────────────────┬──────────┐ ┌ Sidebar ┐
│ Screen-  │   Orb (kleiner) + Status-Text     │ Tool-    │ │ Browser │
│ Share    │                                   │ Chips    │ │ Terminal│
│ (w-56,   │   Antwort-Panel (text-lg/xl,      │ (Stack,  │ │ Shell   │
│ einklapp-│   Markdown, Tabellen, Copy)       │ rechts)  │ │         │
│ bar)     │                                   │          │ │         │
├──────────┴───────────────────────────────────┴──────────┤ └─────────┘
│ Texteingabe (ChatComposer) + Wake-Word / Auflegen        │
└──────────────────────────────────────────────────────────┘
```

- `AudioWorkspace.tsx`: von Flex-Column auf Grid `grid-cols-[auto_1fr_auto] grid-rows-[1fr_auto]`.
- `ScreenSharePanel`: `variant="compact"` – Breite ~14 rem, Vorschau-Thumbnail klein, einklappbar.
- Composer: `ChatContainer hideTranscript` sitzt in der unteren Zeile (fix am unteren Rand); prüfen, dass nur der Composer-Bereich gerendert wird (ggf. Prop `composerOnly`).
- Mobile (< lg): Screen-Share und Chips stapeln sich über/unter der Antwort.

## Phase 2 – Tool-Chips rechts (`VoiceToolChips.tsx`, ersetzt `ToolActivityBubble`)

- Liste der letzten ~6 Tool-Calls der aktuellen Unterhaltung (aus `toolCalls`), neueste oben, laufende mit Spinner, fertige bleiben sichtbar (dimmen statt verschwinden), Fehler rot.
- Neues Modul `lib/toolPresentation.ts` – **eine** Zuordnung `toolName/action → { icon, title, detail, kind }`, auch im normalen Chat (`eventMeta.tsx`) wiederverwendbar:
  - `browser` → Globe · Aktion · URL (gekürzt) · Screenshot-Thumbnail, falls `result.data` ein Bild/`display_images` enthält
  - `shell` → Terminal · Befehl (erste Zeile, mono) · Exit-Status
  - `filesystem` write/append/edit → FilePlus/FilePen · Dateiname · Größe
  - `filesystem` read/list/grep → FileSearch · Pfad
  - `wiki` → BookOpen · Aktion · Titel
  - `http`, `git`, `weather`, `screen_share`, Plugins → eigenes Icon bzw. Fallback Wrench
- Klick-Aktionen je Art:
  - Browser-Chip → rechte Sidebar öffnen, Tab „Browser“, passende Session (`tabId`) auswählen (`useUiStore.setAppSidebarOpen/Tool` + neue `focusBrowserSession(tabId)`).
  - Shell-Chip → Sidebar Tab „Shell“, Eintrag hervorheben.
  - Datei-Chip → `FilePreviewModal` (Phase 4); Zusatz-Buttons „Öffnen“, „Im Browser“ wie `FileLinkChip`.

## Phase 3 – Sidebar: Browser verfolgen + neuer Tab „Shell“

- **Browser:** bei jedem `browser`-Tool-Call im Voice-Tab Sidebar automatisch öffnen (Setting „Sidebar bei Browser-Aktionen automatisch öffnen“, Default an) und Session des Agenten (Default-Session/`tabId`) anwählen. Live-Frame + Timeline existieren schon – nur Auto-Fokus ergänzen.
- **Shell (neuer Tab):** `AppSidebarTool` um `"shell"` erweitern (`lib/uiStore.ts`). Zeigt agentenseitige `shell`-Calls aus `toolCalls` (Befehl, cwd, stdout/stderr, Dauer, Status) als Log mit Copy-Button; Hintergrundprozesse (`action: output/list`) gruppiert. Das bestehende interaktive „Terminal“ bleibt getrennt (Mensch tippt), damit beides nicht vermischt wird.
- Agent-Ausgaben in eigenem kleinen Store `lib/shellActivityStore.ts` (analog `browserActivityStore`), damit Verlauf nicht an `MAX_TOOL_CALL_HISTORY=50` hängt.

## Phase 4 – Datei-Vorschau (`FilePreviewModal.tsx`)

- Lädt via `api.shared.read(path)`; Darstellung nach Typ:
  - `.md` → neuer Markdown-Renderer (Phase 5), Code → Syntax-Highlighter, `.html` → sandboxed `<iframe srcdoc sandbox="">`, `.csv` → Tabelle, Bilder → `<img>` aus `contentBase64`, PDF → `viewUrl` im iframe, sonst Hex/Info.
  - Kopf: Pfad, Größe, Buttons „Kopieren“, „Öffnen“, „Im internen Browser“, „Herunterladen“.
- Wird von Datei-Chips **und** `FileLinkChip` (Eintrag „Vorschau“) genutzt.
- Pfade außerhalb von `/shared-workspace` (z. B. Projekt-Dirs): prüfen, ob `/shared/read` sie ablehnt → dann Chip ohne Vorschau, nur Info.

## Phase 5 – Reichhaltige Antwortdarstellung

- `MarkdownMessage` auf `react-markdown` + `remark-gfm` (Tabellen, Task-Listen, Strikethrough) + `rehype-sanitize` umstellen; bestehende Sonderfälle (CodeBlock mit Copy, `FileLinkChip`-Erkennung via `splitMarkdownSegments`) als Custom-Komponenten erhalten. Bundle-Größe prüfen (Desktop lädt lokal → unkritisch).
- HTML: ```` ```html ```` -Blöcke mit Umschalter „Code / Vorschau“ (Vorschau in sandboxed iframe, kein Script). Rohes Inline-HTML nur durch Sanitizer (kein `rehype-raw` ungefiltert).
- Tabellen: horizontal scrollbar, Header sticky, Button „Als Markdown/CSV kopieren“.
- Copy-Button für die ganze Antwort (Markdown-Rohtext) oben rechts im Antwort-Panel.
- `ReplyBubble` → `VoiceReplyPanel`: nutzt `MarkdownMessage`, `text-lg md:text-xl`, `leading-relaxed`, volle Mittelspalte, scrollbar, Auto-Scroll beim Streamen; „Erneut vorlesen“ als eigener Button statt ganzer Fläche klickbar. TTS bekommt weiter den gestrippten Text (unverändert).
- Bestehende Tests anpassen/ergänzen (`markdownSegments`, neue Tests für Tabellen/HTML-Sanitize).

## Phase 6 – Strukturiertere Antworten (Prompt)

- Voice-Kontext-Hinweis analog `getScreenShareContext()` beim Senden aus dem Voice-Tab anhängen (oder besser serverseitig als System-Hinweis bei `channel=voice`):
  > Antworte gesprochen kurz zusammengefasst; strukturierte Inhalte (Listen, Vergleiche, Daten) zusätzlich als Markdown-Tabelle/Liste; Code und Dateiinhalte in Codeblöcken mit Sprache; keine Tabellen vorlesen.
- `stripMarkdownForSpeech` erweitern: Tabellen → „Tabelle mit N Zeilen, siehe Bildschirm“, Codeblöcke → „Code siehe Bildschirm“ – damit Struktur nicht vorgelesen wird.

## Phase 7 – LLM-Wiki schreibend (Server)

- `wiki-tool.ts`: neue Aktionen `create` und `update` (`append` optional).
  - Parameter: `title`, `content` (Markdown-Body), `folder` (optional, z. B. `sessions/`, `projekte/ducki`), `tags[]`, `aliases[]`, `related[]` (Titel → werden als `[[Wikilink]]` unter „## Verwandt“ angehängt), `summary`.
  - Server erzeugt den Header deterministisch (das Modell schreibt **keine** Frontmatter selbst):
    ```markdown
    ---
    title: "Tailscale Remote Access"
    aliases: ["Tailscale"]
    tags: [netzwerk, remote, ducki]
    created: 2026-12-08
    updated: 2026-12-08
    source: agent-session
    session: 1234
    summary: "WebUI über Tailscale erreichbar machen"
    ---
    # Tailscale Remote Access
    …
    ## Verwandt
    - [[Vite Config]]
    ```
  - Dateiname = Slug des Titels, Pfad strikt unter `resolveWikiRoot()` (Path-Traversal-Check), keine Überschreibung ohne `action=update`; bei `update` `updated:` setzen, `created:` erhalten.
  - Tags `befehl`/`command` beim Schreiben durch den Agenten **verbieten** (sonst könnte der Agent sich selbst dauerhafte Instruktionen geben – `COMMAND_TAGS`).
  - Nach dem Schreiben `ingestNow()` (bzw. nur diese Datei) anstoßen, Status `candidate` statt `approved`, damit der Nutzer Agent-Notizen in der Wiki-Ansicht freigibt (bestehendes `setEntryStatus`).
- `parseFrontmatter` erweitern: `title`, `aliases`, `summary` mitlesen (für Suche/Index).
- Skill/Prompt-Hinweis: „Wichtiges, dauerhaft nützliches Wissen am Ende einer Session mit `wiki action=create` ablegen; vorher `wiki search`, um Duplikate zu vermeiden und per `update` zu ergänzen.“
- Tests: `wiki.test.ts` / neue `wiki-tool.write.test.ts` (Frontmatter-Format, Slug, Traversal, Command-Tag-Sperre, Update erhält `created`).
- Voice-Chip für `wiki create` → Klick öffnet die neue Notiz in der `FilePreviewModal`.

## Phase 8 – Prüfen

- `npm run typecheck` / `test` für `apps/web`, `apps/server`, `packages/tools`.
- Im Browser-Pane (Dev-Server): Voice-Tab mit Testprompts – Browser-Aufruf (Chip + Sidebar folgt), Shell-Befehl (Chip + Shell-Tab), Datei erstellen (Chip + Modal), Tabelle/HTML-Antwort, Wiki-Notiz anlegen (Datei + Frontmatter prüfen, erscheint als Kandidat).
- Dark/Light und schmales Fenster prüfen.

## Phase 9 – Build & Update-Vorbereitung (1.0.25)

1. Vorher klären: Der Bump auf **1.0.24** (`package.json`, `Cargo.toml`, `latest.json`) ist noch uncommittet – committen, falls 1.0.24 bereits ausgeliefert wurde.
2. Web/Server/Packages bauen (dist-Rebuild nötig, siehe Build-Pfade).
3. `apps/tauri-desktop/neue-version.ps1 -Version 1.0.25 -Notes "Voice-Modus: Tool-Chips mit Details, Browser/Shell in der Seitenleiste, Datei-Vorschau, größere Antworten mit Tabellen/HTML, Agent kann ins LLM-Wiki schreiben"` → setzt Versionen, baut, signiert, füllt `update-server/`.
4. Kontrolle: `update-server/` enthält `DucKI-Node_1.0.25_x64-setup.exe`, `.sig`, `latest.json` (Version/URL/Signatur passend); geänderte `components/` ggf. mit hochladen.
5. Upload nach `ducki.cloud/updates/desktop/` macht der Nutzer selbst: erst Installer + `.sig`, **zuletzt** `latest.json`.

## Reihenfolge / Aufwand

| # | Phase | Aufwand | Abhängig von |
|---|---|---|---|
| 1 | Layout | M | – |
| 2 | Tool-Chips + `toolPresentation` | M | 1 |
| 3 | Sidebar Browser-Fokus + Shell-Tab | M | 2 |
| 4 | Datei-Vorschau-Modal | M | 5 (Markdown) |
| 5 | Markdown/Tabellen/HTML + Copy | M–L | – |
| 6 | Prompt + Speech-Strip | S | 5 |
| 7 | Wiki schreibend | M | – (unabhängig, Server) |
| 8 | Prüfen | M | alle |
| 9 | Build 1.0.25 | S | 8 |

Phase 7 (Server) und Phase 5 (Renderer) sind unabhängig vom Layout und können parallel laufen.

## Offene Entscheidungen

- Neue Dependencies `react-markdown`, `remark-gfm`, `rehype-sanitize` ok? (Alternative: eigenen Renderer um Tabellen erweitern – weniger robust.)
- Agent-Wiki-Notizen als `candidate` (Freigabe nötig) oder direkt `approved`?
- Sidebar bei Browser-Aktionen automatisch öffnen – Default an?
