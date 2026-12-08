import { describe, expect, it } from "vitest";
import { compactToolInput, compactToolResult } from "./tool-ui-payload.js";

describe("compactToolInput", () => {
  it("keeps primitives, replaces content with its length and drops objects", () => {
    const out = compactToolInput({ action: "write", path: "/a.md", content: "hallo", nested: { a: 1 }, tags: ["x", "y"] });
    expect(out).toEqual({ action: "write", path: "/a.md", contentLength: 5, tags: ["x", "y"] });
  });
  it("truncates long strings and drops blobs", () => {
    const out = compactToolInput({ command: "x".repeat(1000), image: "A".repeat(5000) });
    expect(String(out["command"]).length).toBe(401);
    expect(out["image"]).toBeUndefined();
  });
});

describe("compactToolResult", () => {
  it("keeps the tail of terminal output", () => {
    const out = compactToolResult({ stdout: `${"a".repeat(5000)} END`, exitCode: 0 });
    expect(String(out?.["stdout"]).endsWith("END")).toBe(true);
    expect(String(out?.["stdout"]).length).toBe(4001);
    expect(out?.["exitCode"]).toBe(0);
  });
  it("returns undefined for non-objects", () => {
    expect(compactToolResult("text")).toBeUndefined();
    expect(compactToolResult([1])).toBeUndefined();
  });
});
