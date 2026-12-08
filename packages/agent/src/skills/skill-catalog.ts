import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, basename } from "node:path";
import type { AgentRuntimeControls, SkillManifest, SkillScore, SkillSummary } from "../config/interfaces_types.js";
import { listPluginSkillDirs } from "../plugins/index.js";
import { skillSelector } from "../skill-selector/selector.js";
import { withManifestCache, listSkillMdFiles } from "../skill-selector/skill-cache.js";
import type { Executor } from "../executor/executor.js";
import type { ToolManifestEntry } from "../tools/tool-registry.js";

/**
 * The agent's view of the skill library: loads SKILL.md manifests (core, plugin and
 * project-local skills, filtered by the bot's whitelist and by conditional activation),
 * reads skill content, and scores/selects skills for a user request.
 *
 * Moved verbatim out of agent.ts. Manifest loading still goes through the shared manifest
 * cache, so creating one catalog per Agent instance costs nothing extra.
 */
export interface SkillCatalogDeps {
  skillsRoot: string;
  allowedSkillSlugs: Set<string> | undefined;
  projectSkillManifests: SkillManifest[];
  executor: Executor;
  getToolManifests: () => ToolManifestEntry[];
}

export class SkillCatalog {
  private readonly skillsRoot: string;
  private readonly allowedSkillSlugs: Set<string> | undefined;
  private readonly projectSkillManifests: SkillManifest[];
  private readonly executor: Executor;

  constructor(private readonly deps: SkillCatalogDeps) {
    this.skillsRoot = deps.skillsRoot;
    this.allowedSkillSlugs = deps.allowedSkillSlugs;
    this.projectSkillManifests = deps.projectSkillManifests;
    this.executor = deps.executor;
  }

  private getToolManifests(): ToolManifestEntry[] {
    return this.deps.getToolManifests();
  }

  parseFrontmatter(content: string): {
    name?: string;
    description?: string;
    primarySkills?: string[];
    relatedSkills?: string[];
    fallbackSkills?: string[];
    fallbackForToolsets?: string[];
    requiresToolsets?: string[];
    fallbackForTools?: string[];
    requiresTools?: string[];
  } {
    if (!content.startsWith("---")) return {};
    const end = content.indexOf("\n---", 3);
    if (end < 0) return {};
    const block = content.slice(3, end).trim();
    const parseSkillList = (raw: string): string[] => {
      const parsed = raw
        .replace(/^\[/, "")
        .replace(/\]$/, "")
        .split(",")
        .map((token) => token.trim().replace(/^['"]|['"]$/g, "").toLowerCase())
        .filter((token) => token.length > 0 && /^[a-z0-9_-]+$/.test(token));
      return Array.from(new Set(parsed));
    };

    const result: {
      name?: string;
      description?: string;
      primarySkills?: string[];
      relatedSkills?: string[];
      fallbackSkills?: string[];
      fallbackForToolsets?: string[];
      requiresToolsets?: string[];
      fallbackForTools?: string[];
      requiresTools?: string[];
    } = {};
    for (const line of block.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx < 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
      if (key === "name") result.name = value;
      if (key === "description") result.description = value;
      if (key === "primary_skills") {
        result.primarySkills = parseSkillList(value);
      }
      if (key === "related_skills") {
        result.relatedSkills = parseSkillList(value);
      }
      if (key === "fallback_skills") {
        result.fallbackSkills = parseSkillList(value);
      }
      if (key === "fallback_for_toolsets") {
        result.fallbackForToolsets = parseSkillList(value);
      }
      if (key === "requires_toolsets") {
        result.requiresToolsets = parseSkillList(value);
      }
      if (key === "fallback_for_tools") {
        result.fallbackForTools = parseSkillList(value);
      }
      if (key === "requires_tools") {
        result.requiresTools = parseSkillList(value);
      }
    }
    return result;
  }

  expandRelatedSkills(
    selected: SkillManifest[],
    installed: SkillManifest[],
    allowlist: Set<string>
  ): SkillManifest[] {
    const bySlug = new Map(installed.map((skill) => [skill.slug, skill]));
    const visited = new Set(selected.map((skill) => skill.slug));
    const queue = [...selected];
    const extras: SkillManifest[] = [];
    // Was 10: with a broad ENABLED_SKILLS allowlist, a BFS over primary/related/fallback chains
    // could pull in up to 10 full SKILL.md files on top of the one auto-selected skill - on
    // every single LLM call of the run, regardless of skillBehavior="automatic". That silently
    // defeated automatic mode's whole point (load only what's relevant). 3 keeps the "pull in
    // closely related skills" behavior the chaining was meant for, without reintroducing
    // "active"-mode-sized prompts through the back door.
    const maxExtras = 3;

    const enqueueByPriority = (slugs: string[]): number => {
      let added = 0;
      for (const candidateSlug of slugs) {
        if (visited.has(candidateSlug)) continue;
        const candidate = bySlug.get(candidateSlug);
        if (!candidate) continue;
        if (allowlist.size > 0 && !allowlist.has(candidate.slug)) continue;

        visited.add(candidate.slug);
        extras.push(candidate);
        queue.push(candidate);
        added++;
        if (extras.length >= maxExtras) break;
      }
      return added;
    };

    while (queue.length > 0 && extras.length < maxExtras) {
      const current = queue.shift();
      if (!current) continue;
      const addedPrimary = enqueueByPriority(current.primarySkills);
      if (extras.length >= maxExtras) break;

      const addedRelated = enqueueByPriority(current.relatedSkills);
      if (extras.length >= maxExtras) break;

      // Fallback skills are only considered when stronger relations are not available.
      if (addedPrimary === 0 && addedRelated === 0) {
        enqueueByPriority(current.fallbackSkills);
      }
    }

    return extras;
  }

  /**
   * Re-scans skills/plugin-skills on disk, but only re-parses SKILL.md content when a
   * SKILL.md/plugin.json actually changed (mtime/size) since the last call - see
   * skill-cache.ts. Editing a skill still takes effect on the very next turn (no
   * restart needed), it just skips the readFileSync+frontmatter-parse work when nothing
   * changed, since this runs on effectively every agent turn.
   */
  loadSkillManifests(): SkillManifest[] {
    let pluginSkillDirs: string[] = [];
    try {
      pluginSkillDirs = listPluginSkillDirs();
    } catch {
      // plugin skill scan is best-effort; never block the built-in skills
    }
    const watchedFiles = [
      ...listSkillMdFiles(this.skillsRoot),
      ...pluginSkillDirs.map((dir) => join(dir, "SKILL.md")),
    ];
    let manifests = withManifestCache(`skills:${this.skillsRoot}`, watchedFiles, () =>
      this.loadSkillManifestsUncached(pluginSkillDirs)
    );
    if (this.allowedSkillSlugs) {
      manifests = manifests.filter((skill) => this.allowedSkillSlugs!.has(skill.slug));
    }
    // Conditional activation: hide skills whose tool/toolset requirements
    // aren't met by the currently available tools.
    manifests = this.filterSkillsByConditionalActivation(manifests);
    // Merge project-local skills with precedence: project skills win over
    // same-slug built-in skills (project > local > external).
    manifests = this.mergeProjectSkills(manifests);
    return manifests;
  }

  /** Merges project-local skills into the manifest list. Project skills
   *  take precedence over same-slug built-in skills. */
  mergeProjectSkills(builtinManifests: SkillManifest[]): SkillManifest[] {
    if (this.projectSkillManifests.length === 0) return builtinManifests;

    const projectSlugs = new Set(this.projectSkillManifests.map((s) => s.slug));
    // Drop built-in skills that share a slug with a project skill (project wins).
    const kept = builtinManifests.filter((s) => !projectSlugs.has(s.slug));
    // Project skills come first (higher priority in the index).
    return [...this.projectSkillManifests, ...kept];
  }

  /**
   * Filters skills based on Hermes-style conditional activation rules.
   * A skill with `requiresToolsets: ["web"]` is hidden when the web toolset
   * is unavailable. A skill with `fallbackForToolsets: ["web"]` is hidden when
   * the web toolset IS available (it's a fallback for when the premium tool
   * is missing). Same pattern for `requiresTools` and `fallbackForTools`.
   */
  filterSkillsByConditionalActivation(manifests: SkillManifest[]): SkillManifest[] {
    // Gather available tool names (executor tools + built-in tools).
    const availableToolNames = new Set<string>();
    if (this.executor) {
      for (const tool of this.executor.listTools()) {
        availableToolNames.add(tool.name);
      }
    }
    // Also consider the built-in tool manifests (tools that the executor
    // can register at runtime, even if not yet registered).
    for (const entry of this.getToolManifests()) {
      if (entry.core) availableToolNames.add(entry.name);
    }

    return manifests.filter((skill) => {
      // requiresToolsets: skill is hidden when any required toolset is missing.
      if (skill.requiresToolsets?.length) {
        for (const ts of skill.requiresToolsets) {
          // A toolset is "available" if at least one tool from that set is present.
          // For now, treat the toolset name as a prefix check (e.g., "web" matches
          // "web_search", "web_extract").
          const hasToolset = [...availableToolNames].some((t) => t.startsWith(ts) || t === ts);
          if (!hasToolset) return false;
        }
      }

      // requiresTools: skill is hidden when any required tool is missing.
      if (skill.requiresTools?.length) {
        for (const t of skill.requiresTools) {
          if (!availableToolNames.has(t)) return false;
        }
      }

      // fallbackForToolsets: skill is hidden when all listed toolsets ARE available.
      if (skill.fallbackForToolsets?.length) {
        const allAvailable = skill.fallbackForToolsets.every((ts) =>
          [...availableToolNames].some((t) => t.startsWith(ts) || t === ts)
        );
        if (allAvailable) return false;
      }

      // fallbackForTools: skill is hidden when all listed tools ARE available.
      if (skill.fallbackForTools?.length) {
        const allAvailable = skill.fallbackForTools.every((t) => availableToolNames.has(t));
        if (allAvailable) return false;
      }

      return true;
    });
  }

  loadSkillManifestsUncached(pluginSkillDirs: string[]): SkillManifest[] {
    if (!existsSync(this.skillsRoot)) return [];
    const dirs = readdirSync(this.skillsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    const result: SkillManifest[] = [];

    for (const entry of dirs) {
      const slug = entry.name;
      const skillPath = join(this.skillsRoot, slug, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const content = readFileSync(skillPath, "utf8");
      const fm = this.parseFrontmatter(content);
      result.push({
        slug,
        name: fm.name ?? slug,
        description: fm.description,
        path: skillPath,
        primarySkills: fm.primarySkills ?? [],
        relatedSkills: fm.relatedSkills ?? [],
        fallbackSkills: fm.fallbackSkills ?? [],
        fallbackForToolsets: fm.fallbackForToolsets,
        requiresToolsets: fm.requiresToolsets,
        fallbackForTools: fm.fallbackForTools,
        requiresTools: fm.requiresTools,
      });
    }

    // Merge skills provided by enabled plugins (plugins/<name>/skills/<skill>). This is how a
    // plugin extends the agent's behavior/UX without any frontend injection - its skills join
    // progressive disclosure like built-in ones.
    for (const skillDir of pluginSkillDirs) {
      const skillPath = join(skillDir, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      const slug = basename(skillDir);
      if (result.some((s) => s.slug === slug)) continue; // built-in wins on slug clash
      const fm = this.parseFrontmatter(readFileSync(skillPath, "utf8"));
      result.push({
        slug,
        name: fm.name ?? slug,
        description: fm.description,
        path: skillPath,
        primarySkills: fm.primarySkills ?? [],
        relatedSkills: fm.relatedSkills ?? [],
        fallbackSkills: fm.fallbackSkills ?? [],
        fallbackForToolsets: fm.fallbackForToolsets,
        requiresToolsets: fm.requiresToolsets,
        fallbackForTools: fm.fallbackForTools,
        requiresTools: fm.requiresTools,
      });
    }

    return result;
  }

  loadSkillContent(manifest: SkillManifest): SkillSummary {
    const content = readFileSync(manifest.path, "utf8");
    return {
      ...manifest,
      content,
    };
  }

  tokenizeForMatching(value: string): string[] {
    return value
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 3);
  }

  scoreSkillMatch(input: string, skill: SkillManifest): number {
    // Calculate Jaccard similarity (token-based matching)
    const inputTokens = new Set(this.tokenizeForMatching(input));
    const skillTokens = new Set(this.tokenizeForMatching(`${skill.slug} ${skill.name} ${skill.description ?? ""}`));
    if (inputTokens.size === 0 || skillTokens.size === 0) return 0;

    let intersection = 0;
    for (const token of inputTokens) {
      if (skillTokens.has(token)) intersection++;
    }

    const union = new Set([...inputTokens, ...skillTokens]).size;
    const jaccardScore = union === 0 ? 0 : intersection / union;

    // Get semantic similarity from embeddings (P3.3)
    const semanticScore = skillSelector.calculateSemanticSimilarity(input, skill.slug);

    // Use SkillSelector's advanced scoring (P2.3)
    // Combines Jaccard, semantic similarity, and success rate
    let score = skillSelector.scoreSkill(input, skill, jaccardScore, semanticScore);

    // Preserve explicit keyword boosting for domain-specific skills
    const normalizedInput = input.toLowerCase();
    const boostAmount = 0.1; // Smaller boost since SkillSelector already scored

    if (
      skill.slug === "workflow-orchestrator" &&
      /(workflow|graph|editor|node|edge|orchestr|run|resume|pipeline)/.test(normalizedInput)
    ) {
      score = Math.min(1, score + boostAmount);
    }

    if (/(review|analyse|analyze|bug|risk|regression)/.test(normalizedInput) && skill.slug === "code-review") {
      score = Math.min(1, score + boostAmount);
    }

    if (/(test|tdd|red\s*green|spec)/.test(normalizedInput) && skill.slug === "test-driven-development") {
      score = Math.min(1, score + boostAmount);
    }

    if (/(plan|roadmap|milestone|strategie|strategy)/.test(normalizedInput) && skill.slug === "plan") {
      score = Math.min(1, score + boostAmount);
    }

    if (
      /(wiki|wissen|knowledge|dokumentation|docs|nachschlagen|recherche|quelle|sources|llm-wiki)/.test(normalizedInput) &&
      /(llm-wiki|knowledge-base|wiki)/.test(skill.slug)
    ) {
      score = Math.min(1, score + boostAmount);
    }

    if (
      this.isDateTimeIntent(input) &&
      /(datum-uhrzeit-tag|datum-uhrzeit|date-time)/.test(skill.slug)
    ) {
      score = Math.min(1, score + boostAmount);
    }

    return Math.min(1, score);
  }

  isDateTimeIntent(input: string): boolean {
    const normalizedInput = input.toLowerCase().trim();
    // "wieviel Uhr"/"wie spät" are at least as common as "Uhrzeit" in natural German but
    // don't contain that compound word, so they were previously invisible to this check.
    // Do not match bare "time"/"date" inside coding goals (runtime, date picker, world clock).
    // Those used to execute the date pre-flight on every CodingAgent macro attempt.
    return /(?:^|\b)(?:welcher\s+tag|welchen\s+tag|welcher\s+wochentag|heute(?:s\s+datum)?|aktuelles?\s+datum|aktuelle\s+uhrzeit|wie\s+viel\s+uhr|wie\s+spät|what(?:'s|\s+is)\s+(?:the\s+)?(?:current\s+)?(?:date|time|day)|what\s+day\s+is\s+it|current\s+(?:date|time)|time\s+now|today(?:'s\s+date)?)(?:\b|$)/i.test(normalizedInput)
      || /^(?:date|time|now|today|datum|uhrzeit|wochentag)[?!.\s]*$/i.test(normalizedInput);
  }

  tokenOverlapCount(input: string, skill: SkillManifest): number {
    const inputTokens = new Set(this.tokenizeForMatching(input));
    const skillTokens = new Set(this.tokenizeForMatching(`${skill.slug} ${skill.name} ${skill.description ?? ""}`));
    let overlap = 0;
    for (const token of inputTokens) {
      if (skillTokens.has(token)) overlap++;
    }
    return overlap;
  }

  rankSkillMatches(input: string, installed: SkillManifest[], alreadySelectedSlugs: Set<string>): SkillScore[] {
    return installed
      .filter((skill) => !alreadySelectedSlugs.has(skill.slug))
      .map((skill) => ({
        skill,
        score: this.scoreSkillMatch(input, skill),
        overlap: this.tokenOverlapCount(input, skill),
      }))
      .sort((a, b) => b.score - a.score);
  }

  selectAutoSkill(
    input: string,
    installed: SkillManifest[],
    alreadySelectedSlugs: Set<string>,
    controls: AgentRuntimeControls
  ): { selected?: SkillManifest; scored: SkillScore[]; reason: string } {
    if (!controls.enableAutoSkillSelection) return { scored: [], reason: "disabled" };
    if (input.trim().length < controls.autoSkillMinInputLength) return { scored: [], reason: "input_too_short" };

    const scored = this.rankSkillMatches(input, installed, alreadySelectedSlugs);
    const best = scored[0];
    const second = scored[1];

    if (!best) return { scored, reason: "no_candidates" };
    if (best.score < controls.autoSkillScoreThreshold) return { scored, reason: "below_threshold" };
    if (best.overlap < controls.autoSkillMinOverlap) return { scored, reason: "overlap_too_low" };
    if (second && best.score - second.score < controls.autoSkillMarginThreshold) {
      return { scored, reason: "ambiguous_top_match" };
    }

    return { selected: best.skill, scored, reason: "selected" };
  }

  extractRequestedSkillSlugs(text: string): { slugs: string[]; stripped: string } {
    const tokens = text.trimStart().split(/\s+/);
    const slugs: string[] = [];
    let idx = 0;
    while (idx < tokens.length) {
      const token = tokens[idx] ?? "";
      if (!token.startsWith("/")) break;
      const slug = token.slice(1).toLowerCase().trim();
      if (!slug || !/^[a-z0-9_-]+$/.test(slug)) break;
      slugs.push(slug);
      idx++;
      if (slugs.length >= 5) break;
    }

    if (slugs.length === 0) return { slugs: [], stripped: text };
    const stripped = tokens.slice(idx).join(" ").trim();
    return { slugs, stripped: stripped.length > 0 ? stripped : text };
  }
}
