import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findCliExecutableSync, resolveCliSpawnSpec, shouldHideChildWindow } from './detect.js';
import { resolveSystemProxyEnv } from './proxy.js';
import type { RunnerType } from './types.js';

const execFileAsync = promisify(execFile);

export interface ModelOption {
  id: string;
  label: string;
  meta?: string;
  /** Exact supported reasoning/thinking efforts for THIS specific model */
  efforts?: string[];
  /** Default effort when user selects this model without picking an explicit effort */
  defaultEffort?: string;
  /** Maps effort -> concrete CLI model ID (used by agy, e.g. high -> gemini-4-neon-high) */
  variantMap?: Record<string, string>;
}

export interface RunnerModelsCatalog {
  models: Record<RunnerType, ModelOption[]>;
  defaults: Record<RunnerType, string>;
  efforts: Record<RunnerType, string[]>;
}

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'];
const AGY_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|ultra|max)$/i;

const HEALTHY_CATALOG_TTL_MS = 5 * 60_000;
const EMPTY_INSTALLED_BACKOFF_MS = 60_000;

let cachedCatalog: { at: number; data: RunnerModelsCatalog } | null = null;
let cachedAgyModels: ModelOption[] = [];
let agyFetchedAt = 0;
let agyInFlight: Promise<ModelOption[]> | null = null;

let cachedPiModels: ModelOption[] = [];
let piFetchedAt = 0;
let piInFlight: Promise<ModelOption[]> | null = null;

function sortEfforts(list: string[]): string[] {
  return Array.from(new Set(list)).sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a.toLowerCase());
    const ib = EFFORT_ORDER.indexOf(b.toLowerCase());
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

function pickHighestEffort(efforts: string[]): string {
  if (efforts.length === 0) return '';
  const sorted = sortEfforts(efforts);
  return sorted[sorted.length - 1] || '';
}

export function readCodexConfigDefaults(): { model: string; efforts: string[] } {
  const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
  const fallbackEfforts = ['low', 'medium', 'high', 'xhigh'];
  if (!fs.existsSync(cfgPath)) return { model: '', efforts: fallbackEfforts };

  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const modelMatch = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = raw.match(/enabled-reasoning-efforts\s*=\s*\[([^\]]+)\]/);
    let efforts = fallbackEfforts;
    if (effortMatch) {
      const parsed = effortMatch[1]
        .split(',')
        .map((s) => s.replace(/["'\s]/g, ''))
        .filter(Boolean);
      if (parsed.length > 0) efforts = sortEfforts(parsed);
    }
    return {
      model: modelMatch?.[1] || '',
      efforts,
    };
  } catch {
    return { model: '', efforts: fallbackEfforts };
  }
}

export function readAgyConfigDefaultModel(): string {
  const cfgPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  if (!fs.existsSync(cfgPath)) return '';
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { model?: string };
    return typeof parsed.model === 'string' ? parsed.model : '';
  } catch {
    return '';
  }
}

export function readClaudeConfigDefaults(): { model: string; efforts: string[] } {
  const cfgPath = path.join(os.homedir(), '.claude', 'settings.json');
  const efforts = ['low', 'medium', 'high', 'max'];
  if (!fs.existsSync(cfgPath)) return { model: '', efforts };
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { model?: string };
    return {
      model: typeof parsed.model === 'string' ? parsed.model.trim() : '',
      efforts,
    };
  } catch {
    return { model: '', efforts };
  }
}

function buildClaudeModelOptions(defaultModel: string, efforts: string[]): ModelOption[] {
  const base: ModelOption[] = [
    { id: 'sonnet', label: 'Claude Sonnet (推荐均衡)', efforts, defaultEffort: 'high' },
    { id: 'opus', label: 'Claude Opus (深度推理)', efforts, defaultEffort: 'high' },
    { id: 'haiku', label: 'Claude Haiku (快速轻量)', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ];
  if (defaultModel && !base.some((m) => m.id.toLowerCase() === defaultModel.toLowerCase())) {
    base.unshift({
      id: defaultModel,
      label: `${defaultModel} (本机默认)`,
      efforts,
      defaultEffort: 'high',
    });
  }
  return base;
}

async function fetchAgyModelsGrouped(): Promise<ModelOption[]> {
  const spec = resolveCliSpawnSpec('agy');
  if (!spec) return [];
  try {
    const { stdout } = await execFileAsync(spec.command, [...spec.prefixArgs, 'models'], {
      timeout: 20_000,
      windowsHide: shouldHideChildWindow(),
      shell: spec.shell,
      env: { ...process.env, ...resolveSystemProxyEnv() },
    });

    const groups = new Map<
      string,
      {
        id: string;
        label: string;
        efforts: string[];
        variantMap: Record<string, string>;
      }
    >();
    const standalone: ModelOption[] = [];

    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.toLowerCase().startsWith('fetching')) continue;
      const parts = trimmed.split(/\t+/);
      const rawId = parts[0].trim();
      const rawLabel = (parts[1] || rawId).trim();
      if (!rawId || !/^[a-z0-9._-]+$/i.test(rawId)) continue;

      const m = rawId.match(AGY_SUFFIX_RE);
      if (m) {
        const familyId = m[1];
        const effort = m[2].toLowerCase();
        const familyLabel = rawLabel.replace(/\s*\((?:Low|Medium|High|XHigh|Max|Ultra|Minimal)\)\s*$/i, '').trim() || familyId;

        let grp = groups.get(familyId);
        if (!grp) {
          grp = { id: familyId, label: familyLabel, efforts: [], variantMap: {} };
          groups.set(familyId, grp);
        }
        grp.efforts.push(effort);
        grp.variantMap[effort] = rawId;
      } else {
        standalone.push({
          id: rawId,
          label: rawLabel,
          efforts: [],
        });
      }
    }

    const groupedList: ModelOption[] = Array.from(groups.values()).map((g) => {
      const sorted = sortEfforts(g.efforts);
      return {
        id: g.id,
        label: g.label,
        efforts: sorted,
        defaultEffort: pickHighestEffort(sorted),
        variantMap: g.variantMap,
      };
    });

    return [...groupedList, ...standalone];
  } catch {
    return [];
  }
}

export function resolvePiConfigDefaultModel(
  piModels: ModelOption[],
  homeDir = os.homedir()
): string {
  const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const piAgentDir = envAgentDir
    ? envAgentDir.startsWith('~/') || envAgentDir.startsWith('~\\')
      ? path.join(homeDir, envAgentDir.slice(2))
      : path.resolve(envAgentDir)
    : path.join(homeDir, '.pi', 'agent');
  let defaultProvider = '';
  let defaultModel = '';

  const settingsPath = path.join(piAgentDir, 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        defaultProvider?: unknown;
        defaultModel?: unknown;
        provider?: unknown;
        model?: unknown;
      };
      defaultProvider =
        typeof parsed.defaultProvider === 'string'
          ? parsed.defaultProvider.trim()
          : typeof parsed.provider === 'string'
            ? parsed.provider.trim()
            : '';
      defaultModel =
        typeof parsed.defaultModel === 'string'
          ? parsed.defaultModel.trim()
          : typeof parsed.model === 'string'
            ? parsed.model.trim()
            : '';
    } catch {
      // ignore invalid settings.json
    }
  }

  const findInCatalog = (provider: string, model: string): ModelOption | undefined => {
    const cleanModel = model.trim();
    const cleanProv = provider.trim();
    if (!cleanModel) return undefined;
    if (cleanModel.includes('/')) {
      return piModels.find((m) => m.id.toLowerCase() === cleanModel.toLowerCase());
    }
    if (cleanProv) {
      const full = `${cleanProv}/${cleanModel}`.toLowerCase();
      const exact = piModels.find((m) => m.id.toLowerCase() === full);
      if (exact) return exact;
    }
    return piModels.find((m) => {
      const idx = m.id.indexOf('/');
      const modelPart = idx >= 0 ? m.id.slice(idx + 1) : m.id;
      return modelPart.toLowerCase() === cleanModel.toLowerCase();
    });
  };

  // 1. Exact match from ~/.pi/agent/settings.json (defaultProvider + defaultModel)
  const fromSettings = findInCatalog(defaultProvider, defaultModel);
  if (fromSettings) return fromSettings.id;

  // 2. Match Pi CLI's native fallback when settings.json defaultModel is absent/stale:
  //    pick the first declared model under defaultProvider (or first provider) in ~/.pi/agent/models.json
  const modelsJsonPath = path.join(piAgentDir, 'models.json');
  if (fs.existsSync(modelsJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')) as {
        providers?: Record<string, { models?: Array<{ id?: unknown }> }>;
      };
      const providers =
        parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object'
          ? parsed.providers
          : (parsed as Record<string, { models?: Array<{ id?: unknown }> }>);
      const orderedProviders: string[] = [];
      if (defaultProvider && providers[defaultProvider]) {
        orderedProviders.push(defaultProvider);
      }
      for (const provKey of Object.keys(providers)) {
        if (!orderedProviders.includes(provKey)) orderedProviders.push(provKey);
      }
      for (const provKey of orderedProviders) {
        const provModels = providers[provKey]?.models;
        if (!Array.isArray(provModels)) continue;
        for (const entry of provModels) {
          const mid = typeof entry?.id === 'string' ? entry.id.trim() : '';
          if (!mid) continue;
          const hit = findInCatalog(provKey, mid);
          if (hit) return hit.id;
        }
      }
    } catch {
      // ignore invalid models.json
    }
  }

  // 3. Fallback when catalog is empty or no config file match
  if (defaultModel) {
    return defaultModel.includes('/') || !defaultProvider
      ? defaultModel
      : `${defaultProvider}/${defaultModel}`;
  }
  return piModels[0]?.id || '';
}

function scorePiModelRank(m: ModelOption): number {
  const lower = `${m.id} ${m.label}`.toLowerCase();
  if (/(opus|o3|o4|gpt-6|gpt-5|claude-5|claude-4|pro\b)/i.test(lower)) return 80;
  if (/(sonnet|gemini)/i.test(lower)) return 55;
  if (/(mini|flash|haiku|lite|nano)/i.test(lower)) return 20;
  return 40;
}

export function getPreferredPiDefaultModel(): string {
  return cachedCatalog?.data.defaults.pi || '';
}

async function fetchPiModels(): Promise<ModelOption[]> {
  const spec = resolveCliSpawnSpec('pi');
  if (!spec) return [];
  try {
    const { stdout } = await execFileAsync(spec.command, [...spec.prefixArgs, '--list-models'], {
      timeout: 10_000,
      windowsHide: shouldHideChildWindow(),
      shell: spec.shell,
      env: { ...process.env, ...resolveSystemProxyEnv() },
    });
    const list: ModelOption[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('provider')) continue;
      const cols = trimmed.split(/\s+/);
      if (cols.length >= 2) {
        const id = `${cols[0]}/${cols[1]}`;
        const thinkingCol = (cols[4] || '').toLowerCase();
        const supportsThinking = thinkingCol !== 'no' && thinkingCol !== 'false';
        const meta = cols.slice(2).join(' · ');
        const piEfforts = supportsThinking
          ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
          : [];
        list.push({
          id,
          label: `${cols[1]} (${cols[0]})`,
          meta,
          efforts: piEfforts,
          defaultEffort: pickHighestEffort(piEfforts),
        });
      }
    }
    list.sort((a, b) => scorePiModelRank(b) - scorePiModelRank(a));
    return list;
  } catch {
    return [];
  }
}

export function inferEffortFromModelId(model: string): string {
  const m = model.toLowerCase().match(/-(xhigh|high|medium|low|max|ultra|minimal)$/);
  return m ? m[1] : '';
}

function findAgyFamilyByRaw(agyModels: ModelOption[], raw: string): ModelOption | undefined {
  const clean = raw.trim();
  if (!clean) return undefined;
  const suffixMatch = clean.match(AGY_SUFFIX_RE);
  const famId = suffixMatch ? suffixMatch[1] : clean;
  const normalizedLabel = clean
    .replace(/\s*\((?:Low|Medium|High|XHigh|Max|Ultra|Minimal)\)\s*$/i, '')
    .trim()
    .toLowerCase();
  return agyModels.find(
    (m) =>
      m.id.toLowerCase() === famId.toLowerCase() ||
      m.label.toLowerCase() === normalizedLabel ||
      Object.values(m.variantMap || {}).some((v) => v.toLowerCase() === clean.toLowerCase())
  );
}

/**
 * Resolve an agy family/variant + requested effort into a real, supported agy concrete model ID.
 * When effort is omitted, defaults to THAT model's highest truly supported effort (never passes unsupported values like "max" for neon).
 */
export function resolveAgyConcreteModel(
  requestedModel?: string,
  requestedEffort?: string
): { concreteModel: string; effectiveEffort: string } {
  const agyModels = cachedCatalog?.data.models.agy || [];
  const cleanModel = (requestedModel || '').trim();
  const cleanEffort = (requestedEffort || '').trim().toLowerCase();

  if (!cleanModel) {
    // Using default model -> always resolve to the family's highest supported effort unless caller explicitly chose another valid effort
    const defRaw = readAgyConfigDefaultModel();
    const found = findAgyFamilyByRaw(agyModels, defRaw) || agyModels[0];
    if (found?.variantMap && Object.keys(found.variantMap).length > 0) {
      const chosenEffort =
        (cleanEffort && found.variantMap[cleanEffort] ? cleanEffort : '') ||
        found.defaultEffort ||
        pickHighestEffort(Object.keys(found.variantMap));
      if (chosenEffort && found.variantMap[chosenEffort]) {
        return { concreteModel: found.variantMap[chosenEffort], effectiveEffort: chosenEffort };
      }
    }
    return { concreteModel: '', effectiveEffort: cleanEffort };
  }

  // Case 1: requestedModel is a grouped family ID (e.g. "gemini-4-neon")
  const byFamily = agyModels.find((m) => m.id === cleanModel);
  if (byFamily) {
    if (byFamily.variantMap && Object.keys(byFamily.variantMap).length > 0) {
      const chosenEffort =
        (cleanEffort && byFamily.variantMap[cleanEffort] ? cleanEffort : '') ||
        byFamily.defaultEffort ||
        pickHighestEffort(Object.keys(byFamily.variantMap));
      return {
        concreteModel: byFamily.variantMap[chosenEffort],
        effectiveEffort: chosenEffort,
      };
    }
    return { concreteModel: byFamily.id, effectiveEffort: '' };
  }

  // Case 2: requestedModel is already a concrete variant ID (e.g. "gemini-4-neon-high") or label
  const fam = findAgyFamilyByRaw(agyModels, cleanModel);
  if (fam?.variantMap && Object.keys(fam.variantMap).length > 0) {
    const m = cleanModel.match(AGY_SUFFIX_RE);
    const chosenEffort =
      (cleanEffort && fam.variantMap[cleanEffort] ? cleanEffort : '') ||
      (m && fam.variantMap[m[2].toLowerCase()] ? m[2].toLowerCase() : '') ||
      fam.defaultEffort ||
      pickHighestEffort(Object.keys(fam.variantMap));
    if (chosenEffort && fam.variantMap[chosenEffort]) {
      return {
        concreteModel: fam.variantMap[chosenEffort],
        effectiveEffort: chosenEffort,
      };
    }
  }

  return { concreteModel: cleanModel, effectiveEffort: cleanEffort };
}

/**
 * Resolve the effective reasoning/thinking effort for ANY runner (agy / codex / pi).
 * When requestedEffort is blank ("默认"), ALWAYS resolves to that specific model's highest truly supported effort.
 */
export function resolveEffectiveEffort(
  runner: RunnerType,
  requestedModel?: string,
  requestedEffort?: string
): string {
  const catalog = cachedCatalog?.data;
  const cleanEffort = (requestedEffort || '').trim().toLowerCase();
  const cleanModel = (requestedModel || '').trim();

  if (runner === 'agy') {
    const { effectiveEffort } = resolveAgyConcreteModel(cleanModel, cleanEffort);
    if (effectiveEffort) return effectiveEffort;
  }

  const models = catalog?.models?.[runner] || [];
  const defaultModelRef = cleanModel || catalog?.defaults?.[runner] || '';
  let matched: ModelOption | undefined;
  if (defaultModelRef) {
    matched =
      runner === 'agy'
        ? findAgyFamilyByRaw(models, defaultModelRef)
        : models.find(
            (m) =>
              m.id.toLowerCase() === defaultModelRef.toLowerCase() ||
              m.label.toLowerCase() === defaultModelRef.toLowerCase()
          );
  }
  if (!matched && models.length > 0) {
    matched = models[0];
  }

  const supported = matched?.efforts;
  if (Array.isArray(supported)) {
    if (supported.length === 0) return '';
    if (cleanEffort && supported.includes(cleanEffort)) return cleanEffort;
    return matched?.defaultEffort || pickHighestEffort(supported);
  }

  if (cleanEffort) return cleanEffort;
  const runnerEfforts = catalog?.efforts?.[runner] || [];
  return pickHighestEffort(runnerEfforts);
}

function readCodexModelsFromCache(fallbackEfforts: string[], defaultModel: string): ModelOption[] {
  const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json');
  const results: ModelOption[] = [];

  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
        models?: Array<{
          slug?: string;
          id?: string;
          display_name?: string;
          visibility?: string;
          default_reasoning_level?: string;
          supported_reasoning_levels?: Array<{ effort?: string }>;
        }>;
      };
      const arr = Array.isArray(parsed?.models) ? parsed.models : [];
      for (const m of arr) {
        if (m.visibility === 'hide') continue;
        const id = (m.slug || m.id || '').trim();
        if (!id) continue;
        const rawEfforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((x) => (x.effort || '').trim()).filter(Boolean)
          : fallbackEfforts;
        const efforts = sortEfforts(rawEfforts);
        const baseLabel = (m.display_name || id).trim();
        results.push({
          id,
          label: id === defaultModel ? `${baseLabel} (本机默认)` : baseLabel,
          efforts,
          defaultEffort: pickHighestEffort(efforts),
        });
      }
    } catch {
      // fall through to config default
    }
  }

  if (defaultModel && !results.some((m) => m.id === defaultModel)) {
    results.unshift({
      id: defaultModel,
      label: `${defaultModel} (本机默认)`,
      efforts: fallbackEfforts,
      defaultEffort: pickHighestEffort(fallbackEfforts),
    });
  }

  return results;
}

function isCliRunnerCacheFresh(
  runner: 'agy' | 'pi',
  fetchedAt: number,
  models: ModelOption[]
): boolean {
  if (fetchedAt <= 0) return false;
  const ttl =
    models.length === 0 && Boolean(findCliExecutableSync(runner))
      ? EMPTY_INSTALLED_BACKOFF_MS
      : HEALTHY_CATALOG_TTL_MS;
  return Date.now() - fetchedAt < ttl;
}

async function ensureAgyModels(force = false): Promise<ModelOption[]> {
  if (!force && isCliRunnerCacheFresh('agy', agyFetchedAt, cachedAgyModels)) {
    return cachedAgyModels;
  }
  if (!force && agyInFlight) {
    return agyInFlight;
  }
  const p = fetchAgyModelsGrouped()
    .then((fetched) => {
      if (fetched.length > 0) {
        cachedAgyModels = fetched;
      }
      agyFetchedAt = Date.now();
      return cachedAgyModels;
    })
    .finally(() => {
      if (agyInFlight === p) agyInFlight = null;
    });
  agyInFlight = p;
  return p;
}

async function ensurePiModels(force = false): Promise<ModelOption[]> {
  if (!force && isCliRunnerCacheFresh('pi', piFetchedAt, cachedPiModels)) {
    return cachedPiModels;
  }
  if (!force && piInFlight) {
    return piInFlight;
  }
  const p = fetchPiModels()
    .then((fetched) => {
      if (fetched.length > 0) {
        cachedPiModels = fetched;
      }
      piFetchedAt = Date.now();
      return cachedPiModels;
    })
    .finally(() => {
      if (piInFlight === p) piInFlight = null;
    });
  piInFlight = p;
  return p;
}

function buildCatalogSnapshot(
  agyModels: ModelOption[],
  rawPiModels: ModelOption[]
): RunnerModelsCatalog {
  const piDefaultId = resolvePiConfigDefaultModel(rawPiModels);
  const piModels = piDefaultId
    ? [
        ...rawPiModels.filter((m) => m.id.toLowerCase() === piDefaultId.toLowerCase()),
        ...rawPiModels.filter((m) => m.id.toLowerCase() !== piDefaultId.toLowerCase()),
      ]
    : rawPiModels;
  const codexCfg = readCodexConfigDefaults();
  const claudeCfg = readClaudeConfigDefaults();
  const agyDefaultRaw = readAgyConfigDefaultModel();

  const codexModels = readCodexModelsFromCache(codexCfg.efforts, codexCfg.model);
  const claudeModels = buildClaudeModelOptions(claudeCfg.model, claudeCfg.efforts);

  const agyAllEfforts = sortEfforts(agyModels.flatMap((m) => m.efforts || []));
  const agyDefaultMatched = findAgyFamilyByRaw(agyModels, agyDefaultRaw) || agyModels[0];
  const agyDefaultId = agyDefaultMatched?.id || agyDefaultRaw || '';

  const data: RunnerModelsCatalog = {
    models: {
      agy: agyModels,
      codex: codexModels,
      claude: claudeModels,
      pi: piModels,
    },
    defaults: {
      agy: agyDefaultId,
      codex: codexCfg.model || codexModels[0]?.id || '',
      claude: claudeCfg.model || 'sonnet',
      pi: piDefaultId || piModels[0]?.id || '',
    },
    efforts: {
      agy: agyAllEfforts,
      codex: codexCfg.efforts,
      claude: claudeCfg.efforts,
      pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
  };

  cachedCatalog = { at: Date.now(), data };
  return data;
}

/**
 * Runner-scoped model catalog warm-up:
 * - `codex` / `claude`: reads fast local config/cache only (0 subprocesses).
 * - `pi`: only probes `pi --list-models` when stale (never blocks on `agy models`).
 * - `agy`: only probes `agy models` when stale (never blocks on `pi`).
 */
export async function ensureRunnerModelsCatalog(
  runner: RunnerType,
  force = false
): Promise<RunnerModelsCatalog> {
  if (runner === 'agy') {
    const agyModels = await ensureAgyModels(force);
    return buildCatalogSnapshot(agyModels, cachedPiModels);
  }
  if (runner === 'pi') {
    const piModels = await ensurePiModels(force);
    return buildCatalogSnapshot(cachedAgyModels, piModels);
  }
  return buildCatalogSnapshot(cachedAgyModels, cachedPiModels);
}

export async function getRunnerModelsCatalog(force = false): Promise<RunnerModelsCatalog> {
  const [agyModels, piModels] = await Promise.all([
    ensureAgyModels(force),
    ensurePiModels(force),
  ]);
  return buildCatalogSnapshot(agyModels, piModels);
}
