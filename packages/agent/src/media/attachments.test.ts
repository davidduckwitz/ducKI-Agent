import { describe, expect, it } from "vitest";
import { AttachmentContentBuilder } from "./attachments.js";

const noopLogger = { warn() {}, info() {}, error() {}, debug() {}, child() { return noopLogger; } } as never;
const builder = new AttachmentContentBuilder({} as never, noopLogger);

describe("AttachmentContentBuilder.buildAttachmentLocationNote", () => {
  it("lists image/audio/other binary attachments with their shared-workspace path", () => {
    const note = builder.buildAttachmentLocationNote([
      { name: "logo.png", path: "chat-uploads/logo.png", mimeType: "image/png" },
      { name: "musik.mp3", path: "chat-uploads\\musik.mp3", mimeType: "audio/mpeg" },
    ]);
    expect(note).toContain("- logo.png: shared-workspace/chat-uploads/logo.png");
    expect(note).toContain("- musik.mp3: shared-workspace/chat-uploads/musik.mp3");
  });

  it("skips video/text/PDF (their own blocks name the path) and attachments without a path", () => {
    const note = builder.buildAttachmentLocationNote([
      { name: "clip.mp4", path: "chat-uploads/clip.mp4", mimeType: "video/mp4" },
      { name: "a.txt", path: "chat-uploads/a.txt", mimeType: "text/plain" },
      { name: "b.pdf", path: "chat-uploads/b.pdf", mimeType: "application/pdf" },
      { name: "remote.png", url: "https://example.com/remote.png", mimeType: "image/png" },
    ]);
    expect(note).toBe("");
  });
});
