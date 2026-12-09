import { describe, expect, it } from "vitest";
import { buildWikiNoteMarkdown, parseFrontmatter, parseWikiLinks, sanitizeAgentNoteTags, slugifyWikiTitle } from "./llm-wiki-service.js";

const dates = { created: "2026-12-01", updated: "2026-12-08" };

describe("slugifyWikiTitle", () => {
  it("transliterates umlauts and strips punctuation", () => {
    expect(slugifyWikiTitle("Größe & Übersicht: Tailscale!")).toBe("groesse-uebersicht-tailscale");
  });
  it("falls back for empty titles", () => {
    expect(slugifyWikiTitle("  !!! ")).toBe("notiz");
  });
});

describe("sanitizeAgentNoteTags", () => {
  it("refuses command tags so the agent cannot promote its own standing instructions", () => {
    expect(sanitizeAgentNoteTags(["Befehl", "command", "#Netzwerk", "remote access"])).toEqual(["netzwerk", "remote-access"]);
  });
});

describe("buildWikiNoteMarkdown", () => {
  it("writes an indexable header the ingest parser understands", () => {
    const md = buildWikiNoteMarkdown(
      { title: "Tailscale Zugriff", content: "Body mit \"Zitat\".", tags: ["netzwerk", "befehl"], aliases: ["Tailscale"], related: ["Vite Config"], summary: "Kurz" },
      dates
    );
    expect(md.startsWith('---\ntitle: "Tailscale Zugriff"\naliases: ["Tailscale"]\ntags: [netzwerk]\ncreated: 2026-12-01\nupdated: 2026-12-08\nsource: agent-session\nsummary: "Kurz"\n---\n')).toBe(true);
    expect(md).toContain("# Tailscale Zugriff\n\nBody mit \"Zitat\".");
    expect(md).toContain("## Verwandt\n\n- [[Vite Config]]");
    const parsed = parseFrontmatter(md);
    expect(parsed.tags).toEqual(["netzwerk"]);
    const links = parseWikiLinks(parsed.body, new Map([["vite-config", "vite-config.md"], ["vite config", "vite-config.md"]]));
    expect(links.map((l) => l.targetRaw)).toContain("Vite Config");
  });

  it("drops model-written frontmatter and a duplicate H1, and does not duplicate inline links", () => {
    const md = buildWikiNoteMarkdown(
      { title: "Notiz", content: "---\ntags: [x]\n---\n# Notiz\nSiehe [[Andere]].", related: ["Andere"] },
      dates
    );
    expect(md.match(/^---$/gm)?.length).toBe(2);
    expect(md.match(/^# Notiz$/gm)?.length).toBe(1);
    expect(md).not.toContain("## Verwandt");
  });
});

describe("LlmWikiService agent notes", async () => {
  const { mkdtempSync, rmSync, existsSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { DatabaseService } = await import("@ducki/database");
  const { SHARED_WORKSPACE_ROOT } = await import("@ducki/tools");
  const { LlmWikiService } = await import("./llm-wiki-service.js");
  const { afterEach, beforeEach, vi } = await import("vitest");
  const noopLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return noopLogger; } } as never;

  let dbDir: string;
  let db: InstanceType<typeof DatabaseService>;
  let vaultRel: string;
  let vaultAbs: string;
  const prevEnv = process.env["WIKI_SHARED_SOURCE_PATH"];

  beforeEach(async () => {
    dbDir = mkdtempSync(join(tmpdir(), "ducki-wiki-agent-"));
    db = new DatabaseService(join(dbDir, "test.db"));
    await db.initialize();
    vaultRel = `llm-wiki-agent-${Math.random().toString(36).slice(2, 8)}`;
    vaultAbs = resolve(SHARED_WORKSPACE_ROOT, vaultRel);
    process.env["WIKI_SHARED_SOURCE_PATH"] = vaultRel;
    await db.setSetting("WIKI_ENABLED", "true");
    await db.setSetting("WIKI_AUTO_APPROVE", "false");
    await db.setSetting("WIKI_SHARED_SOURCE_AUTO_MEMORY", "false");
  });

  afterEach(() => {
    vi.useRealTimers();
    (db as unknown as { client?: { close?: () => void } }).client?.close?.();
    if (prevEnv === undefined) delete process.env["WIKI_SHARED_SOURCE_PATH"];
    else process.env["WIKI_SHARED_SOURCE_PATH"] = prevEnv;
    for (const dir of [dbDir, vaultAbs]) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  it("creates a candidate note, refuses duplicates and approves on decision", async () => {
    const wiki = new LlmWikiService(db, noopLogger);
    const result = await wiki.writeAgentNote({ title: "Build Ablauf", content: "Schritte", folder: "../howto", tags: ["build"] }, "create");
    expect(result.sourceFile).toBe("howto/build-ablauf.md");
    expect(result.sharedPath).toBe(`${vaultRel}/howto/build-ablauf.md`);
    let entries = await db.listLlmWikiEntries(100);
    expect(entries.every((e) => e.status === "candidate")).toBe(true);
    await expect(wiki.writeAgentNote({ title: "Build Ablauf", content: "x", folder: "howto" }, "create")).rejects.toThrow(/already exists/);

    await wiki.decideAgentNote(result.sourceFile, "approve");
    entries = await db.listLlmWikiEntries(100);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.status === "approved")).toBe(true);
  });

  it("update keeps created date and '+' appends", async () => {
    const wiki = new LlmWikiService(db, noopLogger);
    await wiki.writeAgentNote({ title: "Notiz", content: "Erster Teil" }, "create");
    await wiki.writeAgentNote({ title: "Notiz", content: "+ Zweiter Teil" }, "update");
    const text = readFileSync(join(vaultAbs, "notiz.md"), "utf8");
    expect(text).toContain("Erster Teil\n\nZweiter Teil");
    expect(text.match(/^# Notiz$/gm)?.length).toBe(1);
    await wiki.decideAgentNote("notiz.md", "approve");
  });

  it("reject deletes the file and its entries", async () => {
    const wiki = new LlmWikiService(db, noopLogger);
    const result = await wiki.writeAgentNote({ title: "Weg", content: "Inhalt" }, "create");
    await wiki.decideAgentNote(result.sourceFile, "reject");
    expect(existsSync(join(vaultAbs, "weg.md"))).toBe(false);
    expect((await db.listLlmWikiEntries(100)).length).toBe(0);
  });
});
