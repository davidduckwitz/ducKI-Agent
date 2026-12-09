/**
 * Element-level desktop control through vercel-labs/agent-desktop (Windows UI Automation).
 *
 * The model works on accessibility elements ("e12") instead of guessing pixel coordinates, and
 * every action here is headless: no pointer movement, no focus theft. `--headed` is never passed;
 * physical input stays with the coordinate actions in desktop-control.ts.
 *
 * Only a fixed whitelist of agent-desktop commands is reachable. Values travel as `--flag=value`
 * or through stdin, so model text can never become a CLI flag.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveComponentPath } from "@ducki/shared";

export const ELEMENT_READ_ACTIONS = ["list_windows", "snapshot", "find", "get_text"] as const;
export const ELEMENT_WRITE_ACTIONS = ["click_ref", "set_value", "toggle", "select", "expand", "collapse", "focus_window"] as const;
export const ELEMENT_ACTIONS = [...ELEMENT_READ_ACTIONS, ...ELEMENT_WRITE_ACTIONS] as const;
export type ElementActionName = (typeof ELEMENT_ACTIONS)[number];

export interface ElementAction {
  action: ElementActionName;
  window_id?: string;
  app?: string;
  ref?: string;
  root?: string;
  role?: string;
  name?: string;
  text?: string;
  value?: string;
}

const WINDOW_ID = /^w-\d{1,12}$/;
const SHORT_REF = /^[ef]\d{1,6}$/;
const FULL_REF = /^@[a-z0-9]{4,40}:e\d{1,6}$/;
const APP = /^[\w .()-]{1,80}$/;
const ROLE = /^[a-z_]{2,30}$/;

export function isElementAction(action: unknown): action is ElementActionName {
  return typeof action === "string" && (ELEMENT_ACTIONS as readonly string[]).includes(action);
}
export function isElementWriteAction(action: ElementActionName): boolean {
  return (ELEMENT_WRITE_ACTIONS as readonly string[]).includes(action);
}

const str = (value: unknown, max: number, field: string): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw new Error(`${field} muss Text mit höchstens ${max} Zeichen sein`);
  return value;
};

export function validateElementAction(input: Record<string, unknown>): ElementAction {
  const action = input.action;
  if (!isElementAction(action)) throw new Error("Unbekannte Element-Aktion");
  const out: ElementAction = {
    action,
    window_id: str(input.window_id, 20, "window_id"),
    app: str(input.app, 80, "app"),
    ref: str(input.ref, 60, "ref"),
    root: str(input.root, 60, "root"),
    role: str(input.role, 30, "role"),
    name: str(input.name, 200, "name"),
    text: str(input.text, 2000, "text"),
    value: str(input.value, 200, "value"),
  };
  if (out.window_id && !WINDOW_ID.test(out.window_id)) throw new Error("window_id hat das Format w-123 (aus list_windows)");
  if (out.app && !APP.test(out.app)) throw new Error("Ungültiger App-Name");
  if (out.role && !ROLE.test(out.role)) throw new Error("Ungültige Rolle");
  for (const key of ["ref", "root"] as const) {
    const ref = out[key];
    if (ref && !SHORT_REF.test(ref) && !FULL_REF.test(ref)) throw new Error(`${key} muss eine Element-ID wie e12 (snapshot) oder f3 (find) sein`);
  }
  const needsRef = ["click_ref", "set_value", "toggle", "select", "expand", "collapse", "get_text"];
  if (needsRef.includes(action) && !out.ref) throw new Error(`${action} braucht ref (Element-ID aus snapshot/find)`);
  if (["snapshot", "find", "focus_window"].includes(action) && !out.window_id && !out.app) {
    throw new Error(`${action} braucht window_id (aus list_windows) oder app`);
  }
  if (action === "find" && !out.role && !out.name && !out.text) throw new Error("find braucht role, name oder text");
  if (action === "set_value") {
    if (typeof input.text !== "string") throw new Error("set_value braucht text (leer = Feld leeren)");
    out.text = input.text;
  }
  if (action === "select" && !out.value) throw new Error("select braucht value (Name der Option)");
  return out;
}

/** Locates the agent-desktop executable. An npm-global install exposes only a .cmd shim, which
 *  execFile cannot run without a shell, so that case is mapped to the native binary behind it. */
export function resolveAgentDesktop(): string | undefined {
  const found = resolveComponentPath("agent-desktop");
  if (!found || !/\.(cmd|bat)$/i.test(found)) return found;
  const native = join(dirname(found), "node_modules", "agent-desktop", "bin", `agent-desktop-win32-${process.arch}.exe`);
  return existsSync(native) ? native : undefined;
}

export function agentDesktopAvailable(): boolean {
  return process.platform === "win32" && Boolean(resolveAgentDesktop());
}

// ---------------------------------------------------------------------------------------------
// Compact rendering: the raw JSON (actions, role descriptions, native ids) is 3-10x larger than
// what a model needs. One line per element, refs shortened to "e12".
// ---------------------------------------------------------------------------------------------

interface TreeNode {
  ref_id?: string; role?: string; name?: string; value?: string | null; states?: string[];
  children?: TreeNode[]; children_count?: number;
}

const MAX_LINES = 300;
const MAX_CHARS = 20_000;
const clip = (text: string, max = 80): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const shortRef = (ref: string): string => ref.slice(ref.indexOf(":") + 1);

function describe(node: TreeNode): string {
  const parts = [node.role ?? "element"];
  if (node.name) parts.push(JSON.stringify(clip(node.name)));
  if (node.value !== undefined && node.value !== null && node.value !== "" && node.value !== node.name) parts.push(`= ${JSON.stringify(clip(String(node.value), 60))}`);
  const states = (node.states ?? []).filter((s) => !["readonly"].includes(s));
  if (states.length) parts.push(`[${states.join(",")}]`);
  return parts.join(" ");
}

export function renderTree(tree: TreeNode, alias: (ref: string) => string = shortRef): { text: string; truncated: boolean } {
  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  const walk = (node: TreeNode, depth: number): void => {
    if (truncated) return;
    // Unnamed containers without a ref only add depth; flatten them.
    const visible = Boolean(node.ref_id || node.name);
    if (visible) {
      const id = node.ref_id ? alias(node.ref_id) : undefined;
      let line = `${"  ".repeat(depth)}${id ? `${id} ` : ""}${describe(node)}`;
      if (node.children_count && !node.children?.length && id) line += ` (+${node.children_count} – mit root=${id} aufklappen)`;
      if (lines.length >= MAX_LINES || chars + line.length > MAX_CHARS) { truncated = true; return; }
      lines.push(line); chars += line.length + 1;
    }
    for (const child of node.children ?? []) walk(child, visible ? depth + 1 : depth);
  };
  walk(tree, 0);
  return { text: lines.join("\n"), truncated };
}

// ---------------------------------------------------------------------------------------------
// Process
// ---------------------------------------------------------------------------------------------

interface Envelope {
  ok: boolean;
  data?: Record<string, unknown> & { snapshot_id?: string };
  error?: { code?: string; message?: string; suggestion?: string };
}

function run(exe: string, args: string[], signal: AbortSignal, stdin?: string): Promise<Envelope> {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { windowsHide: true, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      const raw = String(stdout).trim();
      // Failed commands still print an envelope (with a non-zero exit code).
      if (raw.startsWith("{")) {
        try { resolve(JSON.parse(raw) as Envelope); return; } catch { /* fall through */ }
      }
      reject(new Error(String(stderr).trim() || error?.message || "Ungültige Antwort von agent-desktop"));
    });
    if (stdin !== undefined) child.stdin?.end(stdin, "utf8");
  });
}

/** Maps the short ids shown to the model onto full agent-desktop refs. "eN" always means the
 *  latest snapshot, "fN" the latest find. A find starts its own snapshot namespace, so reusing the
 *  bare number would silently point at a different element; with the map the worst case is a
 *  STALE_REF from agent-desktop, never a click on the wrong element. */
export function createElementController() {
  let snapshotRefs = new Map<string, string>();
  let findRefs = new Map<string, string>();

  const qualify = (ref: string): string => {
    if (FULL_REF.test(ref)) return ref;
    const full = (ref.startsWith("f") ? findRefs : snapshotRefs).get(ref);
    if (!full) throw new Error(`Element-ID ${ref} ist unbekannt – erst snapshot oder find ausführen und eine ID daraus verwenden`);
    return full;
  };
  const target = (a: ElementAction): string[] =>
    a.window_id ? [`--window-id=${a.window_id}`] : a.app ? [`--app=${a.app}`] : [];

  const failure = (env: Envelope): Error => {
    const code = env.error?.code ?? "FEHLER";
    let hint = env.error?.message ?? "agent-desktop meldet einen Fehler";
    if (code === "STALE_REF") hint += " – neuen snapshot machen und die neue Element-ID verwenden.";
    else if (code === "POLICY_DENIED") hint += " – geht ohne echte Maus/Tastatur nicht. Falls Steuerung freigegeben ist: screenshot + click/type/key mit Koordinaten verwenden.";
    else if (code === "AMBIGUOUS_TARGET") hint += " – window_id aus list_windows angeben oder ein eindeutigeres Element wählen.";
    else if (env.error?.suggestion && !/--headed/.test(env.error.suggestion)) hint += ` – ${env.error.suggestion}`;
    return new Error(`${code}: ${hint}`);
  };

  return {
    reset(): void { snapshotRefs = new Map(); findRefs = new Map(); },

    async run(action: ElementAction, signal: AbortSignal): Promise<Record<string, unknown>> {
      if (process.platform !== "win32") throw new Error("Element-Steuerung benötigt einen lokalen Windows-Server");
      const exe = resolveAgentDesktop();
      if (!exe) throw new Error("agent-desktop ist nicht installiert (Einstellungen > Komponenten). Bis dahin screenshot + Koordinaten verwenden.");
      if (!/^agent-desktop/i.test(basename(exe))) throw new Error("Unerwarteter agent-desktop-Pfad");

      switch (action.action) {
        case "list_windows": {
          const env = await run(exe, ["list-windows", ...(action.app ? [`--app=${action.app}`] : [])], signal);
          if (!env.ok) throw failure(env);
          const windows = (Array.isArray(env.data) ? env.data : []) as Array<Record<string, unknown>>;
          const lines = windows
            .filter((w) => w.visible !== false)
            .map((w) => `${w.id} ${w.app_name} ${JSON.stringify(clip(String(w.title ?? ""), 100))}${w.is_focused ? " [im Vordergrund]" : ""}${w.minimized ? " [minimiert]" : ""}`);
          return { windows: lines.join("\n") || "(keine Fenster)" };
        }
        case "snapshot": {
          const base = ["snapshot", ...target(action), "-i", "--compact"];
          if (action.root) base.push(`--root=${qualify(action.root)}`);
          const take = async (skeleton: boolean) => {
            const env = await run(exe, skeleton ? [...base, "--skeleton"] : base, signal);
            if (!env.ok) throw failure(env);
            const refs = new Map<string, string>();
            const rendered = renderTree((env.data?.tree ?? {}) as TreeNode, (full) => { const id = shortRef(full); refs.set(id, full); return id; });
            return { env, refs, rendered };
          };
          // Full read first; a window too large for the model falls back to a skeleton overview.
          let result = await take(false);
          let overview = false;
          if (result.rendered.truncated && !action.root) { result = await take(true); overview = true; }
          snapshotRefs = result.refs;
          const { env, rendered } = result;
          const window = env.data?.window as { id?: string; title?: string } | undefined;
          return {
            window: window ? `${window.id} ${JSON.stringify(window.title ?? "")}` : undefined,
            elements: rendered.text || "(keine bedienbaren Elemente – evtl. Web-/WebView-Inhalt ohne Bedienungshilfen; dann screenshot verwenden)",
            ...(overview || rendered.truncated ? { note: "Großes Fenster: nur Übersicht. Mit find oder snapshot(root=eN) gezielt aufklappen." } : {}),
          };
        }
        case "find": {
          const args = ["find", ...target(action), "--limit=30"];
          if (action.role) args.push(`--role=${action.role}`);
          if (action.name) args.push(`--name=${action.name}`);
          if (action.text) args.push(`--text=${action.text}`);
          if (action.root) args.push(`--root=${qualify(action.root)}`);
          const env = await run(exe, args, signal);
          if (!env.ok) throw failure(env);
          const matches = ((env.data?.matches ?? []) as TreeNode[]).filter((m) => m.ref_id);
          findRefs = new Map();
          const lines = matches.map((m, i) => { const id = `f${i + 1}`; findRefs.set(id, m.ref_id!); return `${id} ${describe(m)}`; });
          return { matches: lines.join("\n") || "(nichts gefunden)" };
        }
        case "get_text": {
          const env = await run(exe, ["get", qualify(action.ref!), "--property=text"], signal);
          if (!env.ok) throw failure(env);
          return { text: env.data?.value ?? env.data?.text ?? env.data };
        }
        case "focus_window": {
          const env = await run(exe, ["focus-window", ...target(action)], signal);
          if (!env.ok) throw failure(env);
          return { focused: true };
        }
        default: {
          const command = { click_ref: "click", set_value: "set-value", toggle: "toggle", select: "select", expand: "expand", collapse: "collapse" }[action.action];
          const args = [command, qualify(action.ref!)];
          let stdin: string | undefined;
          if (action.action === "set_value") { args.push("--stdin"); stdin = action.text ?? ""; }
          if (action.action === "select") args.push("--", action.value!);
          const env = await run(exe, args, signal, stdin);
          if (!env.ok) throw failure(env);
          const disposition = (env.data?.disposition ?? {}) as { delivery?: string };
          return {
            done: true,
            delivery: disposition.delivery ?? "unknown",
            note: "Ergebnis mit snapshot/find/get_text prüfen; Element-IDs können sich danach ändern.",
          };
        }
      }
    },
  };
}
