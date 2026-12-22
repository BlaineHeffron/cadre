// Google Antigravity CLI (`agy`): binary discovery and model catalog.
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { exec } from '../../lib/exec.mjs';
import { catalogModels, defaultModelForProvider } from './models.mjs';

const MODEL_TTL_MS = 6 * 60 * 60 * 1000;
let cached = null;

function executable(path) {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

/** `AGY_BIN`, then PATH, then ~/.local/bin (the installer's target, often not on a service PATH). */
export function findAgyBinarySync(env = process.env) {
  const explicit = String(env.AGY_BIN || '').trim();
  if (explicit.includes('/')) return executable(explicit) ? explicit : '';
  const name = explicit || 'agy';
  const dirs = [...String(env.PATH || '').split(delimiter).filter(Boolean), join(env.HOME || homedir(), '.local', 'bin')];
  return dirs.map((dir) => join(dir, name)).find(executable) || '';
}

/** Parses `agy models` lines of `id<TAB>label`; other lines (e.g. "Fetching ...") are skipped. */
export function parseAgyModels(output = '') {
  const models = String(output || '').split(/\r?\n/)
    .map((line) => line.trim().split('\t'))
    .filter(([id, label]) => label && /^[a-z0-9][a-z0-9.-]*$/.test(id))
    .map(([id, label]) => ({ id, label: label.trim() }));
  return [...new Map(models.map((entry) => [entry.id, entry])).values()];
}

/** `agy models` when the binary answers, otherwise the catalog list. */
export async function listAgyModels({ binary = findAgyBinarySync(), execImpl = exec, now = Date.now() } = {}) {
  if (cached && cached.binary === binary && now - cached.at < MODEL_TTL_MS) return cached.models;
  let models = [];
  if (binary) {
    const { code, stdout } = await execImpl(binary, ['models'], { timeout: 15000 }).catch(() => ({ code: 1 }));
    if (code === 0) models = parseAgyModels(stdout);
  }
  if (models.length === 0) return catalogModels('agy');
  cached = { binary, at: now, models };
  return models;
}

export async function assertAgyModel(model = '', options = {}) {
  const requested = String(model || '').trim() || defaultModelForProvider('agy');
  const models = await listAgyModels(options);
  if (models.some((entry) => entry.id === requested)) return requested;
  throw Object.assign(
    new Error(`Unsupported Antigravity model "${requested}". Allowed models: ${models.map((entry) => entry.id).join(', ')}`),
    { statusCode: 400, code: 'agy_model_unsupported' },
  );
}
