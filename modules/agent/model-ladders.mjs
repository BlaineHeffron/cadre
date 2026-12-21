import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildPostgresJsonStore } from '../ops/postgres-json-store.mjs';
import { runtimeStatePath } from '../ops/runtime-state.mjs';
import { listCodexRollouts } from '../telegram/binding.mjs';
import { knownSessions, readSessionQuota } from './hook-events.mjs';
import { buildAgentProviderCatalog, getAgentProviderDefinition, isModelCompatibleWithProvider, resolveAgentProviderSelection } from './provider-interface.mjs';

// A limit whose error gives no reset time keeps its rung out this long; a retry that fails marks it again.
const DEFAULT_LIMIT_MS = 3_600_000;
const CODEX_TAIL_BYTES = 512 * 1024;
const CODEX_ROLLOUTS = 10;

const text = (value) => String(value || '').trim();
const iso = (ms) => new Date(ms).toISOString();
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });

function rungKey(provider, model) {
  return `${provider}/${resolveAgentProviderSelection({ provider, model: text(model).replace(/\[[^\]]*\]$/, '') }).model}`;
}

const CLAUDE_WINDOW_MINUTES = { five_hour: 300, seven_day: 10_080, spend_limit: 43_200 };

/** Claude Code's `$.session.usage().rateLimits`: [{ kind, percentUsed, resetsAt: ISO }]. */
export function claudeUsageWindows(rateLimits) {
  return (Array.isArray(rateLimits) ? rateLimits : [])
    .map(({ kind, percentUsed, resetsAt }) => ({ minutes: CLAUDE_WINDOW_MINUTES[kind] || 0, usedPercent: Number(percentUsed), resetsAt: Date.parse(resetsAt) }))
    .filter((window) => Number.isFinite(window.usedPercent) && Number.isFinite(window.resetsAt));
}

/** The last account-wide `rate_limits` snapshot in Codex rollout text (the TUI and the app-server write the same records), or null. */
export function codexUsage(rollout = '') {
  for (const line of rollout.split('\n').reverse()) {
    if (!line.includes('"rate_limits":{')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const limits = record.payload?.rate_limits;
    // Other limit ids meter one model, not the subscription.
    if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) continue;
    const at = Date.parse(record.timestamp);
    const windows = [limits.primary, limits.secondary].filter((window) => window?.resets_at)
      .map((window) => ({ minutes: window.window_minutes || 0, usedPercent: window.used_percent, resetsAt: window.resets_at * 1000 }));
    // A turn refused for another reason (such as spent workspace credits) has no full window to wait for.
    if (limits.rate_limit_reached_type && !windows.some((window) => window.usedPercent >= 100)) {
      windows.push({ minutes: 0, usedPercent: 100, resetsAt: at + DEFAULT_LIMIT_MS });
    }
    return { at, windows };
  }
  return null;
}

async function readCodexUsage() {
  const sessionsDir = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  for (const { filePath } of await listCodexRollouts(sessionsDir, CODEX_ROLLOUTS)) {
    const handle = await open(filePath, 'r').catch(() => null);
    if (!handle) continue;
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, CODEX_TAIL_BYTES);
      const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
      const usage = codexUsage(buffer.toString('utf8'));
      if (usage) return usage;
    } finally {
      await handle.close();
    }
  }
  return null;
}

let store;
let state;
let collecting = Promise.resolve();

/**
 * Folds what sessions reported at their turn ends (hook-events.mjs) into one saved record, so a limit outlives the
 * session that hit it: limits by `provider/model`, usage by provider. The agent-bus observer runs it every pass.
 */
export function collectProviderQuota(now = Date.now()) {
  collecting = collecting.catch(() => {}).then(async () => {
    store ||= buildPostgresJsonStore({ namespace: 'provider_quota', filePath: runtimeStatePath('provider_quota.json') });
    if (!state) {
      const saved = await store.load().catch(() => null);
      state = { limits: { ...saved?.limits }, usage: { ...saved?.usage } };
    }
    let changed = false;
    await Promise.all([...knownSessions()].map(async (session) => {
      if (session.lifecycle === 'ended' || (session.endedAt && !(session.resumedAt > session.endedAt))) return;
      const { limit, usage } = await readSessionQuota(session);
      if (usage?.at > (state.usage[session.provider]?.at || 0)) {
        state.usage[session.provider] = { at: usage.at, windows: claudeUsageWindows(usage.rateLimits) };
        changed = true;
      }
      const provider = limit?.provider === 'codex-app-server' ? 'codex' : limit?.provider;
      // Pi can run providers Cadre has no rung for.
      if (!getAgentProviderDefinition(provider)) return;
      const until = limit.until || limit.at + DEFAULT_LIMIT_MS;
      // agy can report a display name; the session record has the model id it was launched with.
      const named = limit.model && (provider !== 'agy' || isModelCompatibleWithProvider(provider, limit.model));
      const key = rungKey(provider, named ? limit.model : session.model);
      if (until <= now || limit.at <= (state.limits[key]?.at || 0)) return;
      state.limits[key] = { at: limit.at, until };
      changed = true;
    }));
    if (changed) await store.save(state);
    return state;
  });
  return collecting;
}

function rungState({ provider, model }, quota, catalog, now) {
  const key = rungKey(provider, model);
  // A window past its reset says nothing about the new one.
  const reported = quota.usage[provider]?.windows || [];
  const windows = reported.filter((window) => window.resetsAt > now);
  // The longest window is the quota that is lost if unused; the shorter ones only pace it.
  const longest = reported.reduce((best, window) => (window.minutes > (best?.minutes ?? -1) ? window : best), null);
  const exhaustedUntil = Math.max(0, quota.limits[key]?.until || 0,
    ...windows.filter((window) => window.usedPercent >= 100).map((window) => window.resetsAt));
  return {
    provider,
    model: key.slice(provider.length + 1),
    enabled: catalog.find((entry) => entry.id === provider)?.enabled === true,
    remainingPercent: windows.length ? Math.max(0, 100 - Math.max(...windows.map((window) => window.usedPercent))) : null,
    resetsAt: longest?.resetsAt > now ? iso(longest.resetsAt) : null,
    exhaustedUntil: exhaustedUntil > now ? iso(exhaustedUntil) : null,
  };
}

/** Every configured ladder with the live state of each rung, or {} when none is configured. */
export async function describeModelLadders(preferences = {}, now = Date.now()) {
  const ladders = Object.entries(preferences.modelLadders || {});
  if (!ladders.length) return {};
  const [quota, codex] = await Promise.all([collectProviderQuota(now), readCodexUsage()]);
  const current = { ...quota, usage: { ...quota.usage, ...(codex ? { codex } : {}) } };
  const catalog = buildAgentProviderCatalog(preferences);
  return Object.fromEntries(ladders.map(([name, roles]) => [name, Object.fromEntries(Object.entries(roles)
    .map(([role, rungs]) => [role, rungs.map((rung) => rungState(rung, current, catalog, now))]))]));
}

/**
 * The first usable rung. When that rung is metered, the metered rung whose quota resets soonest goes first, so quota
 * about to be lost is used; ties and unmetered rungs keep the operator's order.
 */
export function pickRung(rungs, offered = null) {
  const problem = (rung) => rung.refused || (!rung.enabled || (offered && !offered.includes(rung.provider)) ? 'not available'
    : rung.exhaustedUntil ? `exhausted until ${rung.exhaustedUntil}` : '');
  const usable = rungs.filter((rung) => !problem(rung));
  const skipped = rungs.filter(problem).map((rung) => `${rung.provider}/${rung.model} ${problem(rung)}`).join(', ');
  if (!usable.length) throw fail(`No usable rung: ${skipped}`, 'ladder_exhausted', 429);
  const metered = usable.filter((rung) => rung.resetsAt);
  const rung = usable[0].resetsAt ? metered.reduce((best, next) => (next.resetsAt < best.resetsAt ? next : best)) : usable[0];
  const why = rung.resetsAt ? `${rung.remainingPercent}% left, ${metered.length > 1 ? 'soonest reset' : 'resets'} ${rung.resetsAt}` : 'first usable rung; its quota is not metered';
  return { provider: rung.provider, model: rung.model, reason: skipped ? `${why}; skipped ${skipped}` : why };
}

/**
 * The ladder a new session records (its own, else its spawner's) and, unless the spawn fixes a provider or model, the rung
 * it runs on. `request` reads the spawner's session and the paired machines.
 */
export async function resolveSpawnLadder(input = {}, { principal, preferences, request }) {
  const { ladder, role, provider, model, machine } = input;
  const fixed = Boolean(text(provider) || text(model));
  const configured = preferences?.modelLadders || {};
  const asked = text(ladder);
  if (asked && !configured[asked]) throw fail(`Unknown model ladder "${asked}". Configured: ${Object.keys(configured).join(', ') || 'none'}`, 'ladder_unknown', 400);
  let name = asked;
  if (!name && principal?.type === 'agent' && Object.keys(configured).length) {
    const spawner = await request(`/api/${principal.kind}/sessions/${encodeURIComponent(principal.sessionId)}?lines=1`).catch((error) => {
      // A spawn that relies on the ladder must not fall back to the default provider because the lookup broke.
      if (fixed || error.statusCode === 404) return null;
      throw error;
    });
    name = configured[spawner?.ladder] ? spawner.ladder : '';
  }
  if (!name || fixed) return { name };
  const offered = machine ? (await request('/api/machines')).machines?.find((entry) => entry.id === machine)?.providers : null;
  const roles = (await describeModelLadders(preferences))[name];
  const listed = [text(role), 'default', Object.keys(roles)[0]].find((key) => roles[key]);
  // A DeepSeek launch refuses some requests (it drops the default thinking level and dueno profile), so its rung yields.
  let refused = '';
  // Imported on use, so the agent bus observer does not load the DeepSeek harness early (agent-bus-observer.test.mjs fails if it does).
  const { rejectUnsupportedCapabilities } = await import('../sessions/deepseek-sessions.mjs');
  try { rejectUnsupportedCapabilities({ ...input, thinkingLevel: undefined, mcpProfile: input.mcpProfile === 'dueno' ? undefined : input.mcpProfile }); } catch (error) { refused = error.message.replace(/^DeepSeek Harness does not support/, 'does not support'); }
  const rungs = roles[listed].map((rung) => (refused && rung.provider === 'deepseek' ? { ...rung, refused } : rung));
  return { name, rung: { ladder: name, role: listed, ...pickRung(rungs, offered) } };
}
