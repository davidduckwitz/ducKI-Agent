import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { DatabaseService } from "@ducki/database";
import { webUiAvailable } from "./web-ui.js";

/**
 * Mobile/remote access to this agent via `tailscale serve`.
 *
 * The agent keeps listening on 127.0.0.1 only. Tailscale terminates HTTPS with a real
 * certificate for <machine>.<tailnet>.ts.net and proxies to that loopback port, so only devices
 * in the user's own tailnet can reach it - never the public internet (the agent has shell and
 * filesystem tools). HTTPS also matters functionally: browsers only grant microphone access in a
 * secure context, which plain http://100.x.y.z never is.
 */

export const REMOTE_ACCESS_ENABLED_KEY = "REMOTE_ACCESS_ENABLED";
export const REMOTE_ACCESS_HTTPS_PORT_KEY = "REMOTE_ACCESS_HTTPS_PORT";
/** The proxy target this agent last configured - the only foreign-looking target reconcile may replace. */
const REMOTE_ACCESS_LAST_TARGET_KEY = "REMOTE_ACCESS_LAST_TARGET";
/** The only ports `tailscale serve` accepts for HTTPS. */
export const ALLOWED_HTTPS_PORTS = [443, 8443, 10000] as const;
const DEFAULT_HTTPS_PORT = 443;

export interface TailscaleInfo {
  installed: boolean;
  running: boolean;
  backendState?: string;
  dnsName?: string;
  version?: string;
}

export interface ServeMapping {
  /** Proxy target configured for "/" on the HTTPS port, if any. */
  target?: string;
}

export interface RemoteAccessStatus {
  enabled: boolean;
  httpsPort: number;
  serverPort?: number;
  webUi: boolean;
  tailscale: TailscaleInfo;
  /** `tailscale serve` currently proxies the HTTPS port to this agent. */
  active: boolean;
  /** The HTTPS port is taken by another target (e.g. an old dev setup). */
  conflict?: string;
  url?: string;
  /** Tailnet admin link when Serve/HTTPS certificates are not enabled for the tailnet yet. */
  enableUrl?: string;
  error?: string;
}

// ---- pure helpers (unit tested) -----------------------------------------------------------

export function parseHttpsPort(raw: string | undefined): number {
  const port = Number(raw);
  return (ALLOWED_HTTPS_PORTS as readonly number[]).includes(port) ? port : DEFAULT_HTTPS_PORT;
}

export function parseTailscaleStatus(json: string): Pick<TailscaleInfo, "running" | "backendState" | "dnsName"> {
  try {
    const data = JSON.parse(json) as { BackendState?: string; Self?: { DNSName?: string } };
    const dnsName = data.Self?.DNSName?.replace(/\.$/, "") || undefined;
    return { running: data.BackendState === "Running", backendState: data.BackendState, dnsName };
  } catch {
    return { running: false };
  }
}

/** Finds the "/" proxy target served on `httpsPort` in `tailscale serve status --json`. */
export function parseServeMapping(json: string, httpsPort: number): ServeMapping {
  try {
    const data = JSON.parse(json || "{}") as { Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }> };
    for (const [hostPort, web] of Object.entries(data.Web ?? {})) {
      if (!hostPort.endsWith(`:${httpsPort}`)) continue;
      const root = web.Handlers?.["/"];
      return { target: root?.Proxy ?? root?.Path ?? (root?.Text !== undefined ? "text" : "unbekannt") };
    }
  } catch { /* no/invalid config = nothing served */ }
  return {};
}

export function isAgentTarget(target: string | undefined, serverPort: number): boolean {
  if (!target) return false;
  return new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost):${serverPort}/?$`, "i").test(target.trim());
}

export function extractEnableUrl(output: string): string | undefined {
  return /https:\/\/login\.tailscale\.com\/\S+/.exec(output)?.[0];
}

export function remoteUrl(dnsName: string, httpsPort: number): string {
  return `https://${dnsName}${httpsPort === 443 ? "" : `:${httpsPort}`}/audio`;
}

// ---- tailscale CLI ------------------------------------------------------------------------

function tailscaleExe(): string {
  const override = process.env["TAILSCALE_EXE"]?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const programFiles = `${process.env["ProgramFiles"] ?? "C:\\Program Files"}\\Tailscale\\tailscale.exe`;
    if (existsSync(programFiles)) return programFiles;
  }
  return "tailscale";
}

interface RunResult { code: number | null; stdout: string; output: string; timedOut: boolean }

function runTailscale(args: string[], timeoutMs = 15_000): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let output = "";
    let timedOut = false;
    let proc;
    try {
      proc = spawn(tailscaleExe(), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", output: String(error), timedOut: false });
      return;
    }
    // `serve` waits interactively when Serve isn't enabled for the tailnet yet - it prints the
    // admin link and blocks. The link is all we need from it, so a timeout is a normal outcome.
    const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs);
    proc.stdout?.on("data", (data: Buffer) => { stdout += data.toString(); output += data.toString(); });
    proc.stderr?.on("data", (data: Buffer) => { output += data.toString(); });
    proc.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, output: error.message, timedOut }); });
    proc.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, output, timedOut }); });
  });
}

async function tailscaleInfo(): Promise<TailscaleInfo> {
  const version = await runTailscale(["version"], 5_000);
  if (version.code !== 0) return { installed: false, running: false };
  const status = await runTailscale(["status", "--json", "--peers=false"]);
  return { installed: true, version: version.stdout.split("\n")[0]?.trim(), ...parseTailscaleStatus(status.stdout) };
}

async function serveMapping(httpsPort: number): Promise<ServeMapping> {
  const result = await runTailscale(["serve", "status", "--json"]);
  return result.code === 0 ? parseServeMapping(result.stdout, httpsPort) : {};
}

// ---- operations ---------------------------------------------------------------------------

let lastError: string | undefined;
let lastEnableUrl: string | undefined;

async function settings(db: DatabaseService) {
  return {
    enabled: (await db.getSetting(REMOTE_ACCESS_ENABLED_KEY)) === "true",
    httpsPort: parseHttpsPort(await db.getSetting(REMOTE_ACCESS_HTTPS_PORT_KEY)),
  };
}

export async function remoteAccessStatus(db: DatabaseService, serverPort: number | undefined): Promise<RemoteAccessStatus> {
  const { enabled, httpsPort } = await settings(db);
  const tailscale = await tailscaleInfo();
  const mapping = tailscale.running ? await serveMapping(httpsPort) : {};
  const active = serverPort !== undefined && isAgentTarget(mapping.target, serverPort);
  return {
    enabled,
    httpsPort,
    serverPort,
    webUi: webUiAvailable(),
    tailscale,
    active,
    ...(mapping.target && !active ? { conflict: mapping.target } : {}),
    ...(tailscale.dnsName ? { url: remoteUrl(tailscale.dnsName, httpsPort) } : {}),
    ...(lastEnableUrl && !active ? { enableUrl: lastEnableUrl } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}

/** Points `tailscale serve` at this agent. `replace` overrides another target on that port. */
export async function enableRemoteAccess(db: DatabaseService, serverPort: number, options: { httpsPort?: number; replace?: boolean } = {}): Promise<RemoteAccessStatus> {
  const httpsPort = parseHttpsPort(String(options.httpsPort ?? (await settings(db)).httpsPort));
  await db.setSetting(REMOTE_ACCESS_HTTPS_PORT_KEY, String(httpsPort));
  await db.setSetting(REMOTE_ACCESS_ENABLED_KEY, "true");
  lastError = undefined;
  lastEnableUrl = undefined;
  try {
    const target = await applyServe(serverPort, httpsPort, options.replace === true);
    if (target) await db.setSetting(REMOTE_ACCESS_LAST_TARGET_KEY, target);
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }
  return remoteAccessStatus(db, serverPort);
}

async function applyServe(serverPort: number, httpsPort: number, replace: boolean): Promise<string | undefined> {
  if (!webUiAvailable()) throw new Error("Die Weboberfläche ist in dieser Installation nicht enthalten.");
  const info = await tailscaleInfo();
  if (!info.installed) throw new Error("Tailscale ist nicht installiert. Installiere Tailscale (tailscale.com/download) auf diesem PC und deinem Handy.");
  if (!info.running) throw new Error(`Tailscale ist nicht verbunden (Status: ${info.backendState ?? "unbekannt"}). Öffne die Tailscale-App und melde dich an.`);

  const mapping = await serveMapping(httpsPort);
  if (isAgentTarget(mapping.target, serverPort)) return undefined;
  if (mapping.target && !replace) {
    throw new Error(`Port ${httpsPort} wird in Tailscale schon für „${mapping.target}" genutzt. Ersetzen oder einen anderen Port wählen.`);
  }

  const target = `http://127.0.0.1:${serverPort}`;
  const result = await runTailscale(["serve", "--bg", "--yes", `--https=${httpsPort}`, target], 20_000);
  const enableUrl = extractEnableUrl(result.output);
  if (enableUrl) {
    lastEnableUrl = enableUrl;
    throw new Error("HTTPS/Serve ist in deinem Tailnet noch nicht freigeschaltet. Öffne den Link, bestätige und klicke dann erneut auf „Aktivieren“.");
  }
  if (result.code !== 0 || result.timedOut) {
    const detail = result.output.trim().split("\n").slice(-3).join(" ");
    throw new Error(`tailscale serve fehlgeschlagen${detail ? `: ${detail}` : ""}`);
  }
  return target;
}

/** Removes only this agent's mapping - a foreign target on the same port is left alone. */
export async function disableRemoteAccess(db: DatabaseService, serverPort: number | undefined): Promise<RemoteAccessStatus> {
  const { httpsPort } = await settings(db);
  await db.setSetting(REMOTE_ACCESS_ENABLED_KEY, "false");
  lastError = undefined;
  lastEnableUrl = undefined;
  const info = await tailscaleInfo();
  if (info.running && serverPort !== undefined) {
    const mapping = await serveMapping(httpsPort);
    if (isAgentTarget(mapping.target, serverPort)) {
      const result = await runTailscale(["serve", `--https=${httpsPort}`, "off"]);
      if (result.code !== 0) lastError = `Freigabe konnte nicht entfernt werden: ${result.output.trim().split("\n").pop() ?? ""}`;
    }
  }
  return remoteAccessStatus(db, serverPort);
}

/** At startup: if remote access is on, re-point Serve at this run's port. Quiet on failure. */
export async function reconcileRemoteAccess(db: DatabaseService, serverPort: number): Promise<void> {
  const { enabled, httpsPort } = await settings(db);
  if (!enabled) return;
  const mapping = await serveMapping(httpsPort).catch(() => ({} as ServeMapping));
  // Only take over the mapping this agent set up itself on an earlier port - never a foreign service.
  const lastTarget = await db.getSetting(REMOTE_ACCESS_LAST_TARGET_KEY);
  const staleAgentMapping = !!mapping.target && !!lastTarget && mapping.target.replace(/\/$/, "") === lastTarget;
  try {
    const target = await applyServe(serverPort, httpsPort, staleAgentMapping);
    if (target) await db.setSetting(REMOTE_ACCESS_LAST_TARGET_KEY, target);
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }
}
