import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getPluginSettings,
  setPluginSetting,
  getPluginRuntimeConfig,
  type PluginSettingSpecLike,
} from "../src/plugin-settings.js";
import { closeAllPluginDbs } from "../src/plugin-storage.js";

const specs: PluginSettingSpecLike[] = [
  { key: "region", type: "string", default: "eu" },
  { key: "max_items", type: "number", default: 10 },
  { key: "api_token", type: "secret" },
];

beforeAll(() => {
  process.env.DUCKI_PLUGINS_DIR = mkdtempSync(join(tmpdir(), "ducki-settings-"));
  delete process.env.DUCKI_SECRET_KEY;
});
afterAll(() => {
  closeAllPluginDbs();
  delete process.env.DUCKI_PLUGINS_DIR;
});

describe("plugin settings store", () => {
  const plugin = "settings-test";

  it("returns defaults and null secret before anything is set", async () => {
    const values = await getPluginSettings(plugin, specs);
    expect(values).toEqual({ region: "eu", max_items: 10, api_token: null });
  });

  it("persists plain settings with type coercion", async () => {
    await setPluginSetting(plugin, "region", "us", specs);
    await setPluginSetting(plugin, "max_items", 42, specs);
    const values = await getPluginSettings(plugin, specs);
    expect(values.region).toBe("us");
    expect(values.max_items).toBe(42);
  });

  it("masks a stored secret in the API view but decrypts it for the runtime", async () => {
    await setPluginSetting(plugin, "api_token", "secret-abc", specs);

    const masked = await getPluginSettings(plugin, specs);
    expect(masked.api_token).toBe("***");

    const runtime = await getPluginRuntimeConfig(plugin, specs);
    expect(runtime.secrets.api_token).toBe("secret-abc");
    expect(runtime.settings.region).toBe("us");
    expect(runtime.settings.max_items).toBe(42);
  });

  it("ignores a masked value so it never overwrites a stored secret", async () => {
    await setPluginSetting(plugin, "api_token", "***", specs);
    const runtime = await getPluginRuntimeConfig(plugin, specs);
    expect(runtime.secrets.api_token).toBe("secret-abc");
  });

  it("clears a secret when set to empty string", async () => {
    await setPluginSetting(plugin, "api_token", "", specs);
    const runtime = await getPluginRuntimeConfig(plugin, specs);
    expect(runtime.secrets.api_token).toBeUndefined();
  });

  it("rejects unknown setting keys", async () => {
    await expect(setPluginSetting(plugin, "nope", "x", specs)).rejects.toThrow();
  });
});

describe("host-provided defaults (DUCKI_PLUGIN_DEFAULTS)", () => {
  const plugin = "host-defaults-test";
  afterAll(() => { delete process.env.DUCKI_PLUGIN_DEFAULTS; });

  it("fills unset settings and secrets, masked in the API view", async () => {
    process.env.DUCKI_PLUGIN_DEFAULTS = JSON.stringify({ [plugin]: { region: "supervisor", api_token: "sup-token" } });
    expect(await getPluginSettings(plugin, specs)).toEqual({ region: "supervisor", max_items: 10, api_token: "***" });
    const runtime = await getPluginRuntimeConfig(plugin, specs);
    expect(runtime.settings.region).toBe("supervisor");
    expect(runtime.secrets.api_token).toBe("sup-token");
  });

  it("never beats a value the user stored", async () => {
    await setPluginSetting(plugin, "region", "mine", specs);
    await setPluginSetting(plugin, "api_token", "my-token", specs);
    const runtime = await getPluginRuntimeConfig(plugin, specs);
    expect(runtime.settings.region).toBe("mine");
    expect(runtime.secrets.api_token).toBe("my-token");
  });

  it("ignores malformed JSON", async () => {
    process.env.DUCKI_PLUGIN_DEFAULTS = "{not json";
    const runtime = await getPluginRuntimeConfig("host-defaults-other", specs);
    expect(runtime.settings.region).toBe("eu");
    expect(runtime.secrets.api_token).toBeUndefined();
  });
});
