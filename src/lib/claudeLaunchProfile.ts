import { getCatalogEntry, getLaunchEfforts, type ModelChoice } from "./agentCatalog";
import catalog from "./claudeLaunchCatalog.json";

export const CLAUDE_COLLAB_TOOLS = catalog.tools;
export const CLAUDE_SUBAGENT_MODELS = catalog.subagentModels;

export interface ClaudeCollabChoices {
  models?: string[];
  effort?: string;
}

export interface ClaudeLaunchProfile {
  subagent_models?: string[];
  collab?: Record<string, ClaudeCollabChoices>;
}

type ModelChoices = readonly { value: string }[];

function orderedModels(models: readonly string[], catalog: ModelChoices): string[] {
  const known = catalog.map(({ value }) => value);
  const unknown = [...new Set(models.filter((value) => !known.includes(value)))].sort();
  return known.filter((value) => models.includes(value)).concat(unknown);
}

export function toggleClaudeModel(current: string[] = [], value: string, catalog: ModelChoices): string[] {
  if (!value) return [];
  return current.includes(value) ? current.filter((model) => model !== value) : orderedModels([...current, value], catalog);
}

export function collabModelChoices(tool: typeof CLAUDE_COLLAB_TOOLS[number], localCodexModels?: readonly ModelChoice[]) {
  if (tool.cli !== "codex" || !localCodexModels?.length) return tool.models;
  return tool.models.filter(({ value }) => localCodexModels.some(model => model.value === value));
}

export function collabEfforts(cli: string, models: readonly string[] = [], localCodexModels?: readonly ModelChoice[]): readonly string[] {
  if (cli === "codex" && localCodexModels?.length
    && models.some(model => !localCodexModels.some(({ value }) => value === model))) return [];
  const entry = getCatalogEntry(cli);
  // An agy collaborator takes its effort as an instruction, not as a launch flag beside the id.
  return getLaunchEfforts(entry).filter((effort) => models.every((model) => getLaunchEfforts(entry, cli === "agy" ? undefined : model, cli === "codex" ? localCodexModels : undefined).includes(effort)));
}

function unknownModel(models: string[] | undefined, catalog: ModelChoices): boolean {
  return !!models?.some((model) => !catalog.some(({ value }) => value === model));
}

export function claudeProfileIssue(profile: ClaudeLaunchProfile, localCodexModels?: readonly ModelChoice[]): string | undefined {
  if (unknownModel(profile.subagent_models, CLAUDE_SUBAGENT_MODELS)) return "Unknown Claude subagent model";
  for (const [id, choices] of Object.entries(profile.collab ?? {})) {
    const tool = CLAUDE_COLLAB_TOOLS.find((candidate) => candidate.id === id);
    if (!tool) return "Unknown Claude collaboration tool";
    if (unknownModel(choices.models, collabModelChoices(tool, localCodexModels))) {
      return "Unknown " + id + " collaboration model";
    }
    if (choices.effort && !collabEfforts(tool.cli, choices.models, localCodexModels).includes(choices.effort)) {
      return "Unknown " + id + " effort for the selected model";
    }
  }
}

export function claudeLaunchProfileEnv(profile: ClaudeLaunchProfile): Record<string, string> {
  const env: Record<string, string> = {};
  const tools = CLAUDE_COLLAB_TOOLS.filter(({ id }) => Object.prototype.hasOwnProperty.call(profile.collab ?? {}, id));
  env.MYCMUX_LAUNCH_COLLAB = tools.map(({ id }) => id).join(",") || "none";
  if (profile.subagent_models?.length) env.MYCMUX_LAUNCH_SUBAGENT_MODELS = orderedModels(profile.subagent_models, CLAUDE_SUBAGENT_MODELS).join(",");
  for (const { id, models } of tools) {
    const choices = profile.collab?.[id];
    const prefix = "MYCMUX_LAUNCH_COLLAB_" + id.toUpperCase();
    if (choices?.models?.length) env[prefix + "_MODELS"] = orderedModels(choices.models, models).join(",");
    if (choices?.effort) env[prefix + "_EFFORT"] = choices.effort;
  }
  return env;
}

export function hasClaudeLaunchOptions(args?: Record<string, unknown> | null): boolean {
  return Object.keys(args ?? {}).some((key) => /^(?:collab|subagentModel|subagent_model|collab(?:Codex|Agy|Grok)(?:Model|Effort)|collab_(?:codex|agy|grok)_(?:model|effort))$/.test(key));
}

export function socketClaudeLaunchEnv(
  args: Record<string, unknown> | undefined | null, target: string, resuming: boolean,
): Record<string, string> {
  if (!hasClaudeLaunchOptions(args)) return {};
  if (target !== "claude" || resuming) throw new Error("Claude launch profiles require a new Claude conversation");
  function choice(camel: string, snake: string): string | undefined {
    const value = args?.[camel] ?? args?.[snake];
    if (value === undefined) return;
    if (typeof value !== "string" || !value.trim()) throw new Error("Invalid " + camel);
    return value;
  }
  const raw = choice("collab", "collab") ?? "none";
  const ids = raw === "none" ? [] : raw.split(",");
  if (new Set(ids).size !== ids.length || ids.some((id) => !CLAUDE_COLLAB_TOOLS.some((tool) => tool.id === id))) {
    throw new Error("Invalid collaboration tools");
  }
  const collab: Record<string, ClaudeCollabChoices> = {};
  for (const tool of CLAUDE_COLLAB_TOOLS) {
    const title = tool.id[0].toUpperCase() + tool.id.slice(1);
    const models = choice("collab" + title + "Model", "collab_" + tool.id + "_model")?.split(",");
    const effort = choice("collab" + title + "Effort", "collab_" + tool.id + "_effort");
    if (ids.includes(tool.id)) collab[tool.id] = { models, effort };
    else if (models || effort) throw new Error("Select " + tool.id + " before setting its model or effort");
  }
  const profile = { subagent_models: choice("subagentModel", "subagent_model")?.split(","), collab };
  const issue = claudeProfileIssue(profile);
  if (issue) throw new Error(issue);
  return claudeLaunchProfileEnv(profile);
}

export interface SavedClaudeLaunch {
  name: string;
  model: string;
  effort: string;
  profile: ClaudeLaunchProfile;
  unavailable?: true;
  invalidFields?: string[];
}

export function normalizeClaudeLaunchName(name: string): string | undefined {
  const trimmed = name.trim().normalize("NFC");
  return trimmed && !/[\r\n]/.test(trimmed) && Array.from(trimmed).length <= 24 ? trimmed : undefined;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// A stored unknown model stays visible for correction. Malformed values must
// also open the editor instead of silently launching the default combination.
function savedModels(plural: unknown, singular: unknown, catalog: ModelChoices): string[] | undefined {
  if (plural === undefined && (singular == null || singular === "")) return [];
  if (plural !== undefined && singular !== undefined) return undefined;
  const models = plural === undefined ? [singular] : plural;
  return Array.isArray(models) && models.every((model) => typeof model === "string")
    ? orderedModels(models, catalog) : undefined;
}

export function normalizeSavedClaudeLaunches(value: unknown): SavedClaudeLaunch[] {
  if (!Array.isArray(value)) return [];
  const entries = new Map<string, SavedClaudeLaunch>();
  const string = (value: unknown) => typeof value === "string" ? value : undefined;
  for (const original of value) {
    const entry = asObject(original);
    const name = normalizeClaudeLaunchName(string(entry.name) ?? "");
    if (!name || entries.has(name)) continue;
    const profile = asObject(entry.profile);
    const subagents = savedModels(profile.subagent_models, profile.subagent_model, CLAUDE_SUBAGENT_MODELS);
    const collab: Record<string, ClaudeCollabChoices> = Object.create(null);
    const invalidFields = new Set<string>(
      entry.unavailable === true && Array.isArray(entry.invalidFields)
        ? entry.invalidFields.filter((key): key is string => typeof key === "string")
        : [],
    );
    for (const key of ["model", "effort"]) {
      if (entry[key] !== undefined && typeof entry[key] !== "string") invalidFields.add(key);
    }
    if (entry.profile !== undefined && entry.profile !== profile) invalidFields.add("profile");
    if (!subagents) invalidFields.add("profile." + ("subagent_models" in profile ? "subagent_models" : "subagent_model"));
    if (profile.collab !== undefined && asObject(profile.collab) !== profile.collab) invalidFields.add("profile.collab");
    for (const key of Object.keys(profile)) {
      if (!["subagent_model", "subagent_models", "collab"].includes(key)) invalidFields.add("profile." + key);
    }
    for (const [id, value] of Object.entries(asObject(profile.collab))) {
      const pick = asObject(value);
      const catalog = CLAUDE_COLLAB_TOOLS.find((tool) => tool.id === id);
      const models = savedModels(pick.models, pick.model, catalog?.models ?? []);
      const path = "profile.collab." + id;
      if (pick !== value) {
        invalidFields.add(path);
        continue;
      }
      if (!models) invalidFields.add(path + ("models" in pick ? ".models" : ".model"));
      if (pick.effort !== undefined && typeof pick.effort !== "string") invalidFields.add(path + ".effort");
      for (const key of Object.keys(pick)) {
        if (!["model", "models", "effort"].includes(key)) invalidFields.add(path + "." + key);
      }
      collab[id] = { ...(models?.length ? { models } : {}), ...(typeof pick.effort === "string" ? { effort: pick.effort } : {}) };
    }
    entries.set(name, { name, model: string(entry.model) ?? "", effort: string(entry.effort) ?? "",
      profile: { ...(subagents?.length ? { subagent_models: subagents } : {}), collab },
      ...(invalidFields.size || entry.unavailable === true ? { unavailable: true, invalidFields: [...invalidFields] } : {}) });
  }
  return [...entries.values()];
}

export function selectedClaudeCollabTools(profile: ClaudeLaunchProfile) {
  return CLAUDE_COLLAB_TOOLS.filter(({ id }) => Object.prototype.hasOwnProperty.call(profile.collab ?? {}, id));
}

export function claudeProfileSummary(profile: ClaudeLaunchProfile): string {
  const tools = selectedClaudeCollabTools(profile).map(({ id, label, models }) => {
    const choice = profile.collab?.[id];
    const names = choice?.models?.map((model) => models.find(({ value }) => value === model)?.label ?? model);
    const options = [names?.join("+"), choice?.effort].filter(Boolean).join("·");
    return options ? label + "(" + options + ")" : label;
  }).join("+");
  return [profile.subagent_models?.length ? "サブ " + profile.subagent_models.join(",") : "", tools].filter(Boolean).join(" · ");
}
