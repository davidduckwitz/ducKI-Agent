// Container entrypoint for the DucKI agent (see ../Dockerfile).
//
// Does what the desktop shell does before it spawns the server (apps/tauri-desktop/src-tauri/src/
// seed.rs, backend.rs): pins every runtime path below one persistent data directory, seeds core
// prompts/skills/built-in plugins into it, then starts the server in this process. Runs as a Home
// Assistant add-on too: /data/options.json (written by the Supervisor) is read when present, and
// with SUPERVISOR_TOKEN the homeassistant plugin is preconfigured against the Supervisor proxy.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(APP, "apps/server");
const DATA = resolve(process.env.DUCKI_DATA_DIR || "/data");
const log = (msg) => console.log(`[ducki-start] ${msg}`);

// --- Home Assistant add-on options --------------------------------------------------------------
function readAddonOptions() {
  const file = join(DATA, "options.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    log(`options.json unreadable, ignoring it: ${error.message}`);
    return null;
  }
}

const options = readAddonOptions();
if (options) {
  log("Home Assistant add-on options found");
  if (options.shared_workspace) process.env.SHARED_WORKSPACE_PATH ||= String(options.shared_workspace);
  if (options.log_level) process.env.LOG_LEVEL ||= String(options.log_level);
  // Free-form variables for everything else the server reads from the environment
  // (provider keys, DUCKI_EXPLORE_MODEL, ...). Names are restricted to plain env identifiers.
  for (const entry of Array.isArray(options.env_vars) ? options.env_vars : []) {
    const name = String(entry?.name ?? "").trim();
    if (/^[A-Z_][A-Z0-9_]*$/i.test(name)) process.env[name] = String(entry?.value ?? "");
    else if (name) log(`Skipping env var with invalid name: ${name}`);
  }
}

// Inside a Home Assistant add-on (homeassistant_api: true) the Supervisor proxies Core's REST and
// WebSocket API at http://supervisor/core with this token - the homeassistant plugin gets both as
// defaults, so it works without a long-lived token. A value saved in the plugin settings wins.
if (process.env.SUPERVISOR_TOKEN) {
  let defaults = {};
  try { defaults = JSON.parse(process.env.DUCKI_PLUGIN_DEFAULTS || "{}"); } catch { defaults = {}; }
  defaults.homeassistant = {
    base_url: "http://supervisor/core",
    access_token: process.env.SUPERVISOR_TOKEN,
    ...(defaults.homeassistant ?? {}),
  };
  process.env.DUCKI_PLUGIN_DEFAULTS = JSON.stringify(defaults);
  log("Supervisor detected: homeassistant plugin preconfigured");
}

// --- Paths ---------------------------------------------------------------------------------------
process.env.DUCKI_HOME ||= DATA;
process.env.SHARED_WORKSPACE_PATH ||= join(DATA, "shared-workspace");
process.env.DUCKI_PLUGINS_DIR ||= join(DATA, "plugins");
process.env.SKILLS_PATH ||= join(DATA, "skills");
process.env.DATABASE_PATH ||= join(DATA, "storage", "ducki.db");
process.env.DUCKI_WEB_DIST ||= join(APP, "apps/web/dist");
if (!process.env.PUPPETEER_EXECUTABLE_PATH && existsSync("/usr/bin/chromium")) {
  process.env.PUPPETEER_EXECUTABLE_PATH = "/usr/bin/chromium";
}
for (const dir of [DATA, process.env.SHARED_WORKSPACE_PATH, process.env.DUCKI_PLUGINS_DIR, process.env.SKILLS_PATH, dirname(process.env.DATABASE_PATH)]) {
  mkdirSync(dir, { recursive: true });
}

// --- Seeding -------------------------------------------------------------------------------------
const buildId = (() => {
  try { return readFileSync(join(APP, "BUILD_ID"), "utf8").trim(); } catch { return "dev"; }
})();
const stampFile = join(DATA, ".seed-stamp");
const seededBuild = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : "";
const isNewBuild = seededBuild !== buildId;
const backupDir = join(DATA, "backups", `seed-${buildId.replace(/[^\w.-]/g, "_")}`);

function* walkFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full);
    else if (entry.isFile()) yield full;
  }
}

/**
 * Brings bundled files into a user directory. Missing files are always added. On a new image
 * build, a bundled file that differs from the user's copy replaces it - the user's copy is moved
 * to /data/backups/seed-<build>/ first - so core skills get updates without losing local edits.
 * Files the user added (no bundled counterpart) are never touched.
 */
function syncBundled(src, dest, label, { updateExisting }) {
  if (!existsSync(src)) return;
  let added = 0;
  let updated = 0;
  for (const file of walkFiles(src)) {
    const rel = relative(src, file);
    const target = join(dest, rel);
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(file, target);
      added += 1;
    } else if (updateExisting && statSync(target).isFile() && !readFileSync(target).equals(readFileSync(file))) {
      const backup = join(backupDir, label, rel);
      mkdirSync(dirname(backup), { recursive: true });
      copyFileSync(target, backup);
      copyFileSync(file, target);
      updated += 1;
    }
  }
  if (added || updated) log(`${label}: ${added} added, ${updated} updated${updated ? ` (old copies in ${backupDir})` : ""}`);
}

// cwd is the data dir, like the desktop app: the server reads ./prompts relative to it.
syncBundled(join(SERVER, "prompts"), join(DATA, "prompts"), "prompts", { updateExisting: false });
syncBundled(join(SERVER, "skills"), process.env.SKILLS_PATH, "skills", { updateExisting: isNewBuild });

// Built-in plugins: a plugin folder is installed once and then belongs to the user (its data/,
// settings and updates via the plugin catalog).
const builtinPlugins = join(SERVER, "plugins-builtin");
if (existsSync(builtinPlugins)) {
  for (const entry of readdirSync(builtinPlugins, { withFileTypes: true })) {
    const dest = join(process.env.DUCKI_PLUGINS_DIR, entry.name);
    if (!entry.isDirectory() || existsSync(dest)) continue;
    cpSync(join(builtinPlugins, entry.name), dest, { recursive: true });
    log(`plugin installed: ${entry.name}`);
  }
}
// Plugin code imports bare packages (e.g. "ws"); Node resolves them by walking up to
// <plugins>/node_modules, which points at the server's own dependencies.
const pluginModules = join(process.env.DUCKI_PLUGINS_DIR, "node_modules");
if (!existsSync(pluginModules)) {
  try {
    symlinkSync(join(SERVER, "node_modules"), pluginModules, "dir");
  } catch (error) {
    log(`Could not link plugin node_modules: ${error.message}`);
  }
}
if (isNewBuild) writeFileSync(stampFile, `${buildId}\n`);

// --- Start ---------------------------------------------------------------------------------------
process.chdir(DATA);
log(`DucKI ${buildId}: data ${DATA}, workspace ${process.env.SHARED_WORKSPACE_PATH}, port ${process.env.PORT ?? "3001"}`);
await import(pathToFileURL(join(SERVER, "dist/index.js")).href);
