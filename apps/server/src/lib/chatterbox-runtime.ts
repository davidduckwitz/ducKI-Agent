import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type { DatabaseService } from "@ducki/database";
import { createVenv } from "./pocket-tts-runtime.js";
import { PYTHON_DATA_DIR, PYTHON_SCRIPTS_DIR as scripts, prepareVenv, pythonServerEnv, venvPython } from "./python-paths.js";
import { run } from "./qwen-tts-runtime.js";
import { modelServerEnv } from "./secrets-store.js";
import { resetSttEnvironmentCache } from "./stt-runtime.js";

let child: ChildProcess | undefined;
let operation: Promise<unknown> | undefined;
let lastError: string | undefined;
const intentionallyStopped = new WeakSet<ChildProcess>();

export function localChatterboxUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Serversteuerung erfordert eine lokale HTTP-URL (localhost oder 127.0.0.1 ohne Pfad).");
  }
  return url;
}

async function endpoint(db: DatabaseService) {
  return localChatterboxUrl(await db.getSetting("CHATTERBOX_SERVER_URL") || "http://127.0.0.1:8890");
}

// ---- Python environment -------------------------------------------------------------------
// Chatterbox shares .venv with the STT server. The STT setup only installs faster-whisper, so a
// venv (re)built from there has no torch/chatterbox: the server still starts (lazy load) but
// "Modell laden" fails with "No module named 'torch'". Hence an explicit check + setup here.
const VENV_DIR = `${PYTHON_DATA_DIR}.venv`;
const VENV_PYTHON = venvPython(VENV_DIR);
let setupPhase: string | undefined;
let envCache: { ready: boolean; missing: string[]; cpuOnlyTorch: boolean; checkedAt: number } | undefined;

function pythonPath(): string {
  return process.env["CHATTERBOX_PYTHON"] || (existsSync(VENV_PYTHON) ? VENV_PYTHON : "python");
}

let nvidiaPresent: boolean | undefined;
async function hasNvidiaGpu(): Promise<boolean> {
  nvidiaPresent ??= (await run("nvidia-smi", [], { timeoutMs: 10_000 })).code === 0;
  return nvidiaPresent;
}

// find_spec/metadata only: importing torch + chatterbox would take seconds on every status poll.
const PROBE = [
  "import importlib.util as u, importlib.metadata as m",
  "missing = [n for n in ('torch', 'torchaudio', 'chatterbox', 'flask', 'waitress') if u.find_spec(n) is None]",
  "print('MISSING=' + ','.join(missing))",
  "print('TORCH=' + (m.version('torch') if 'torch' not in missing else ''))",
].join("\n");

async function inspectEnvironment(force = false) {
  if (!force && envCache && Date.now() - envCache.checkedAt < 60_000) return envCache;
  const probe = await run(pythonPath(), ["-c", PROBE], { timeoutMs: 60_000 });
  const missingLine = /MISSING=(.*)/.exec(probe.output)?.[1]?.trim();
  const missing = probe.code === 0 && missingLine !== undefined ? missingLine.split(",").filter(Boolean) : ["python"];
  const torchVersion = /TORCH=(.*)/.exec(probe.output)?.[1]?.trim() ?? "";
  const cpuOnlyTorch = !!torchVersion && !torchVersion.includes("+cu") && await hasNvidiaGpu();
  envCache = { ready: missing.length === 0, missing, cpuOnlyTorch, checkedAt: Date.now() };
  return envCache;
}

/** Installs PyTorch (CUDA on NVIDIA machines) + Chatterbox V3 into .venv. Several GB; only on explicit user action. */
async function setupEnvironment() {
  const fail = (message: string, output: string): never => {
    throw new Error(`${message}\n${output.trim().split("\n").slice(-6).join("\n")}`);
  };
  try {
    // A server running from the incomplete venv would keep the old (torch-less) interpreter state.
    if (child) await stopManaged();
    const hasUv = (await run("uv", ["--version"], { timeoutMs: 10_000 })).code === 0;
    if (!process.env["CHATTERBOX_PYTHON"] && !prepareVenv(VENV_DIR)) {
      setupPhase = "Erstelle Python-Umgebung (.venv) …";
      const output = await createVenv(VENV_DIR, hasUv);
      if (output !== undefined) fail("Python-Umgebung konnte nicht erstellt werden. Installiere Python 3.12 (oder uv: https://docs.astral.sh/uv/).", output);
    }
    const python = pythonPath();
    if ((await run("git", ["--version"], { timeoutMs: 10_000 })).code !== 0) {
      fail("Git wird benötigt: Chatterbox V3 wird aus dem Upstream-Repository installiert. Bitte Git für Windows installieren.", "");
    }
    // torch comes from the PyTorch CUDA index (PyPI only has CPU builds for Windows); unsafe-best-match
    // lets chatterbox's torch==2.6.0 pin resolve to 2.6.0+cuXXX. The STT requirements are resolved in
    // the same run so the shared venv stays consistent (numpy etc.).
    const cuda = await hasNvidiaGpu();
    const torchIndex = process.env["CHATTERBOX_TORCH_INDEX_URL"] || "https://download.pytorch.org/whl/cu126";
    const args = ["-r", `${scripts}requirements-chatterbox.txt`, "-r", `${scripts}requirements-stt.txt`,
      ...(cuda ? ["--index-url", torchIndex, "--extra-index-url", "https://pypi.org/simple"] : [])];
    setupPhase = cuda ? "Installiere PyTorch (CUDA) und Chatterbox V3 – mehrere GB, das dauert …" : "Installiere PyTorch und Chatterbox V3 …";
    const install = hasUv
      ? await run("uv", ["pip", "install", "--python", python, ...(cuda ? ["--index-strategy", "unsafe-best-match"] : []), ...args], { timeoutMs: 3_600_000 })
      : await run(python, ["-m", "pip", "install", ...args], { timeoutMs: 3_600_000 });
    if (install.code !== 0) fail("Installation von Chatterbox fehlgeschlagen (Internet/Speicherplatz prüfen).", install.output);
    setupPhase = "Prüfe Installation …";
    resetSttEnvironmentCache();
    const env = await inspectEnvironment(true);
    if (!env.ready) fail(`Installation abgeschlossen, aber nicht importierbar: ${env.missing.join(", ")}.`, "");
    if (env.cpuOnlyTorch) fail("PyTorch wurde ohne CUDA-Unterstützung installiert, obwohl eine NVIDIA-GPU vorhanden ist. Treiber prüfen oder CHATTERBOX_TORCH_INDEX_URL setzen.", "");
  } finally { setupPhase = undefined; }
}

export async function chatterboxStatus(db: DatabaseService) {
  const url = await endpoint(db);
  let health: Record<string, unknown> | undefined;
  try {
    const response = await fetch(new URL("health", url), { signal: AbortSignal.timeout(2000) });
    if (response.ok) health = await response.json() as Record<string, unknown>;
  } catch { /* A stopped server is a normal status. */ }
  // A loaded model proves the environment; otherwise check it (a reachable lazy-load server says nothing).
  const env = health?.["modelLoaded"] ? undefined : await inspectEnvironment();
  return { reachable: !!health, managed: !!child, working: !!operation, phase: setupPhase, error: lastError,
    envReady: env ? env.ready : true, missingPackages: env?.missing ?? [], cpuOnlyTorch: env?.cpuOnlyTorch ?? false,
    autoStart: (await db.getSetting("CHATTERBOX_AUTO_START")) !== "false", health };
}

async function modelRequest(db: DatabaseService, action: "load" | "unload") {
  const response = await fetch(new URL(`model/${action}`, await endpoint(db)), {
    method: "POST", signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) {
    const text = await response.text();
    const hint = /No module named/.test(text) ? " – Python-Umgebung unvollständig: Server stoppen und „Umgebung einrichten“ wählen." : "";
    if (hint) envCache = undefined;
    throw new Error(`Chatterbox: ${text}${hint}`);
  }
}

async function start(db: DatabaseService) {
  if ((await chatterboxStatus(db)).reachable) return;
  const url = await endpoint(db);
  if (!child) {
    const env = await inspectEnvironment(true);
    if (!env.ready) {
      throw new Error(`Die Python-Umgebung für Chatterbox ist unvollständig (fehlt: ${env.missing.join(", ")}). Bitte zuerst „Umgebung einrichten“ wählen.`);
    }
    const python = pythonPath();
    const proc = spawn(python, [`${scripts}chatterbox_server.py`], {
      cwd: scripts, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...pythonServerEnv(), ...(await modelServerEnv(db)), CHATTERBOX_HOST: "127.0.0.1", CHATTERBOX_PORT: url.port || "80", CHATTERBOX_LAZY_LOAD: "1", CHATTERBOX_MODEL: "v3" },
    });
    child = proc;
    proc.stdout?.on("data", (data: Buffer) => console.info(`[Chatterbox] ${data.toString().trim()}`));
    proc.stderr?.on("data", (data: Buffer) => { console.error(`[Chatterbox] ${data.toString().trim()}`); });
    proc.on("error", (error) => { lastError = error.message; if (child === proc) child = undefined; });
    proc.on("exit", (code) => {
      if (child === proc) { child = undefined; if (code && !intentionallyStopped.has(proc)) lastError = `Chatterbox beendet (Code ${code}). Python-Installation und Server-Log prüfen.`; }
    });
  }
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!child) throw new Error(lastError || "Chatterbox konnte nicht gestartet werden.");
    if ((await chatterboxStatus(db)).reachable) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  stopChatterbox();
  throw new Error("Chatterbox-Serverstart hat das Zeitlimit überschritten.");
}

export function stopChatterbox() {
  // Never terminate an unrelated process found by port or PID lookup.
  if (!child?.pid) return;
  intentionallyStopped.add(child);
  if (process.platform === "win32") {
    // A venv's python.exe is a launcher: terminate its owned interpreter child too.
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
  } else {
    child.kill();
  }
}

async function stopManaged() {
  if (!child) throw new Error("Dieser Server wurde extern gestartet. Bitte im ursprünglichen Terminal stoppen und danach hier starten.");
  const proc = child;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Server konnte nicht gestoppt werden.")), 10_000);
    proc.once("exit", () => { clearTimeout(timer); resolve(); });
    try { stopChatterbox(); }
    catch (error) { clearTimeout(timer); reject(error); }
  });
}

export function controlChatterbox(db: DatabaseService, action: "start" | "stop" | "load" | "unload" | "setup") {
  if (operation) throw new Error("Eine Chatterbox-Aktion läuft bereits.");
  lastError = undefined;
  operation = (async () => {
    if (action === "setup") {
      await setupEnvironment();
    } else if (action === "stop") {
      await stopManaged();
    } else if (action === "start") {
      await start(db);
      await modelRequest(db, "load");
    } else {
      await modelRequest(db, action);
    }
  })().catch((error: unknown) => {
    lastError = error instanceof Error ? error.message : String(error);
    throw error;
  }).finally(() => { operation = undefined; });
  return operation;
}

export async function autoStartChatterbox(db: DatabaseService) {
  const provider = await db.getSetting("DEFAULT_TEXT_TO_SPEECH_PROVIDER") || "chatterbox";
  if (provider !== "chatterbox" || await db.getSetting("CHATTERBOX_AUTO_START") === "false") return;
  // External servers retain their own lifecycle, including deliberately unloaded models.
  if ((await chatterboxStatus(db)).reachable || operation) return;
  // Autostart never triggers the multi-GB install; the user opts in via "Umgebung einrichten".
  const env = await inspectEnvironment();
  if (!env.ready) { lastError = `Python-Umgebung unvollständig (fehlt: ${env.missing.join(", ")}) – bitte „Umgebung einrichten“ wählen.`; return; }
  await controlChatterbox(db, "start");
}
