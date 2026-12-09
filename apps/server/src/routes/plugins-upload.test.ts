import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * POST /api/plugins/:name/upload streams a raw binary body to
 * shared-workspace/plugin-uploads/<plugin>/. It replaced the base64-in-JSON video upload of the
 * video-editor page, which broke for big files (50 MB JSON limit, or an empty data URL from the
 * browser -> "video_base64 ist erforderlich"). Pin down: big bodies work, the path is scoped,
 * and disabled/unknown plugins and JSON bodies are refused.
 */

const workspace = mkdtempSync(join(tmpdir(), "ducki-plugin-upload-"));
process.env["SHARED_WORKSPACE_PATH"] = workspace;

let server: Server;
let base: string;

beforeAll(async () => {
  // Imported after SHARED_WORKSPACE_PATH is set: the root is fixed at module load.
  const { pluginsRouter } = await import("./plugins.js");
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.locals["pluginManager"] = {
    requestReload: () => ({ applied: true, deferred: false }),
    getPlugins: () => [
      { name: "video-editor", enabled: true, toolNames: ["video_editor"] },
      { name: "off-plugin", enabled: false, toolNames: [] },
    ],
    getTools: () => [],
  };
  app.use("/api/plugins", pluginsRouter);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/plugins`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(workspace, { recursive: true, force: true });
});

describe("POST /api/plugins/:name/upload", () => {
  it("streams a body far above the JSON limit to plugin-uploads/<plugin>/ and returns its path", async () => {
    const body = Buffer.alloc(60 * 1024 * 1024, 7); // > 50 MB JSON limit
    const res = await fetch(`${base}/video-editor/upload?filename=${encodeURIComponent("Mein Clip (1).mp4")}`, {
      method: "POST",
      headers: { "Content-Type": "video/mp4" },
      body,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { path: string; size: number } };
    expect(json.data.size).toBe(body.length);
    expect(json.data.path).toMatch(/^plugin-uploads\/video-editor\/\d+-[0-9a-f]{8}-Mein Clip _1_\.mp4$/);
    const abs = join(workspace, json.data.path);
    expect(readFileSync(abs).equals(body)).toBe(true);
  });

  it("cannot escape the upload folder through the filename", async () => {
    const res = await fetch(`${base}/video-editor/upload?filename=${encodeURIComponent("..\\..\\evil.mp4")}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("x"),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { path: string } };
    expect(json.data.path.startsWith("plugin-uploads/video-editor/")).toBe(true);
    expect(json.data.path).toMatch(/-evil\.mp4$/);
    expect(existsSync(join(workspace, "evil.mp4"))).toBe(false);
  });

  it("refuses disabled or unknown plugins, JSON bodies and empty uploads", async () => {
    const post = (name: string, type: string, body: string | Buffer) =>
      fetch(`${base}/${name}/upload?filename=a.mp4`, { method: "POST", headers: { "Content-Type": type }, body });
    expect((await post("off-plugin", "video/mp4", "x")).status).toBe(409);
    expect((await post("nope", "video/mp4", "x")).status).toBe(404);
    expect((await post("video-editor", "application/json", "{}")).status).toBe(415);
    expect((await post("video-editor", "video/mp4", Buffer.alloc(0))).status).toBe(400);
    const left = readdirSync(join(workspace, "plugin-uploads", "video-editor"));
    expect(left.every((f) => !f.endsWith("-a.mp4"))).toBe(true);
  });
});
