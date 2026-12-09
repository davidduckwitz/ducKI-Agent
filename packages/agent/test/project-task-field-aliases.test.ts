import { describe, it, expect } from "vitest";
import { AliasNormalizer } from "../src/tools/input-normalizer";

// Regression: the alias table used to map project name -> title and task title -> name,
// the opposite of what the tools read. Every well-formed create then lost its required
// field and was rejected in preflight ("project:create requires field 'name'").
describe("project/task field aliases", () => {
  const normalizer = new AliasNormalizer();

  it("keeps project.name and maps title onto it", async () => {
    const kept = await normalizer.normalize("project", { action: "create", name: "Spiel" });
    expect(kept?.normalized ?? { name: "Spiel" }).toMatchObject({ name: "Spiel" });
    const mapped = await normalizer.normalize("project", { action: "create", title: "Spiel" });
    expect(mapped?.normalized).toMatchObject({ name: "Spiel" });
  });

  it("keeps task.title and maps name onto it", async () => {
    const kept = await normalizer.normalize("task", { action: "create", title: "M1" });
    expect(kept?.normalized ?? { title: "M1" }).toMatchObject({ title: "M1" });
    const mapped = await normalizer.normalize("task", { action: "create", name: "M1" });
    expect(mapped?.normalized).toMatchObject({ title: "M1" });
  });
});
