import { describe, expect, it } from "vitest";
import {
  extractEnableUrl,
  isAgentTarget,
  parseHttpsPort,
  parseServeMapping,
  parseTailscaleStatus,
  remoteUrl,
} from "./remote-access.js";

describe("remote access helpers", () => {
  it("reads the tailnet name and state from `tailscale status --json`", () => {
    const json = JSON.stringify({ BackendState: "Running", Self: { DNSName: "david-pc.tail1234.ts.net." } });
    expect(parseTailscaleStatus(json)).toEqual({ running: true, backendState: "Running", dnsName: "david-pc.tail1234.ts.net" });
    expect(parseTailscaleStatus(JSON.stringify({ BackendState: "NoState", Self: { DNSName: "" } }))).toMatchObject({ running: false, dnsName: undefined });
    expect(parseTailscaleStatus("not json")).toEqual({ running: false });
  });

  it("finds the proxy target for the chosen HTTPS port only", () => {
    const json = JSON.stringify({
      TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
      Web: {
        "pc.tail.ts.net:443": { Handlers: { "/": { Proxy: "http://localhost:5173" } } },
        "pc.tail.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3001" } } },
      },
    });
    expect(parseServeMapping(json, 443)).toEqual({ target: "http://localhost:5173" });
    expect(parseServeMapping(json, 8443)).toEqual({ target: "http://127.0.0.1:3001" });
    expect(parseServeMapping(json, 10000)).toEqual({});
    expect(parseServeMapping("{}", 443)).toEqual({});
    expect(parseServeMapping("", 443)).toEqual({});
  });

  it("recognises only this agent's port as its own target", () => {
    expect(isAgentTarget("http://127.0.0.1:3001", 3001)).toBe(true);
    expect(isAgentTarget("http://localhost:3001/", 3001)).toBe(true);
    expect(isAgentTarget("http://localhost:5173", 3001)).toBe(false);
    expect(isAgentTarget("http://127.0.0.1:30011", 3001)).toBe(false);
    expect(isAgentTarget(undefined, 3001)).toBe(false);
  });

  it("extracts the tailnet admin link Serve prints when HTTPS is not enabled", () => {
    const out = "Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=nABC123\n";
    expect(extractEnableUrl(out)).toBe("https://login.tailscale.com/f/serve?node=nABC123");
    expect(extractEnableUrl("Available within your tailnet")).toBeUndefined();
  });

  it("only accepts ports Serve allows and builds the voice-mode URL", () => {
    expect(parseHttpsPort("8443")).toBe(8443);
    expect(parseHttpsPort("80")).toBe(443);
    expect(parseHttpsPort(undefined)).toBe(443);
    expect(remoteUrl("pc.tail.ts.net", 443)).toBe("https://pc.tail.ts.net/audio");
    expect(remoteUrl("pc.tail.ts.net", 8443)).toBe("https://pc.tail.ts.net:8443/audio");
  });
});
