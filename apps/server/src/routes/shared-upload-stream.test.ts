import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * POST /api/shared/upload-stream replaced the base64-in-JSON chat upload for big files: /upload
 * is capped by the 50 MB JSON limit (~37 MB of file). Pin down that big raw bodies land intact,
 * chat uploads still become artifacts, and bad requests leave no (partial) file behind.
 */

const workspace = mkdtempSync(join(tmpdir(), "ducki-shared-stream-"));
process.env["SHARED_WORKSPACE_PATH"] = workspace;

const artifacts: Array<{ filename: string; path: string; sizeBytes: number; mimeType: string; source: string }> = [];
let server: Server;
let base: string;

beforeAll(async () => {
  // Imported after SHARED_WORKSPACE_PATH is set: the root is fixed at module load.
  const { sharedRouter } = await import("./shared.js");
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.locals["db"] = { createArtifact: async (a: (typeof artifacts)[number]) => { artifacts.push(a); } };
  app.use("/api/shared", sharedRouter);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/shared`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(workspace, { recursive: true, force: true });
});

const post = (query: string, body: Buffer | string, type = "video/mp4") =>
  fetch(`${base}/upload-stream?${query}`, { method: "POST", headers: { "Content-Type": type }, body });

describe("POST /api/shared/upload-stream", () => {
  it("stores a body above the JSON limit intact under chat-uploads and records an artifact", async () => {
    const body = Buffer.alloc(60 * 1024 * 1024, 3);
    const res = await post("fileName=gross.mp4&folder=chat-uploads", body);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { path: string; size: number } };
    expect(json.data).toMatchObject({ path: "chat-uploads/gross.mp4", size: body.length });
    expect(readFileSync(join(workspace, "chat-uploads", "gross.mp4")).equals(body)).toBe(true);
    expect(artifacts.at(-1)).toMatchObject({ filename: "gross.mp4", path: "chat-uploads/gross.mp4", sizeBytes: body.length, mimeType: "video/mp4", source: "chat_upload" });
    expect(readdirSync(join(workspace, "chat-uploads")).some((f) => f.includes(".part-"))).toBe(false);
  });

  it("does not record artifacts for plain file-browser uploads", async () => {
    const before = artifacts.length;
    const res = await post("fileName=notiz.txt", "hallo", "text/plain");
    expect(res.status).toBe(200);
    expect(readFileSync(join(workspace, "notiz.txt"), "utf8")).toBe("hallo");
    expect(artifacts.length).toBe(before);
  });

  it("refuses traversal, JSON bodies, missing names and empty bodies without leaving files", async () => {
    expect((await post("fileName=x.mp4&folder=../outside", "x")).status).toBe(400);
    expect((await post("fileName=x.mp4", "{}", "application/json")).status).toBe(415);
    expect((await post("folder=chat-uploads", "x")).status).toBe(400);
    expect((await post("fileName=leer.mp4&folder=chat-uploads", Buffer.alloc(0))).status).toBe(400);
    expect(existsSync(join(workspace, "..", "outside"))).toBe(false);
    expect(existsSync(join(workspace, "chat-uploads", "leer.mp4"))).toBe(false);
    expect(readdirSync(join(workspace, "chat-uploads")).some((f) => f.includes(".part-"))).toBe(false);
  });
});
