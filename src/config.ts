import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function configPath(name: string) {
  const { XDG_CONFIG_HOME, HOME } = process.env;
  const base = XDG_CONFIG_HOME || (HOME ? join(HOME, '.config') : undefined);
  return base ? join(base, 'proof', name) : undefined;
}

function storeLines(source: string) {
  return source.split(/\r?\n/).filter((name, index) => index === 0 || name.length > 0);
}

export function addStoreProject(project: string, path: string) {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const projects = storeLines(source).slice(1);
  if (!projects.length || projects.includes(project)) return false;
  appendFileSync(path, `${source.endsWith('\n') ? '' : '\n'}${project}\n`);
  return true;
}

export function storeConfig(project: string): { url?: string; excluded?: string } {
  let value = process.env.PROOF_STORE;
  let source = 'PROOF_STORE';
  let projects: string[] = [];
  if (value === undefined) {
    const path = configPath('store');
    if (!path) return {};
    source = path;
    try {
      const lines = storeLines(readFileSync(source, 'utf8'));
      value = lines[0];
      projects = lines.slice(1);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw new Error(`cannot read store configuration from ${source}`);
    }
  }
  try {
    const url = new URL(value ?? '');
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname)
      throw new Error('invalid URL');
    if (projects.length && !projects.includes(project))
      return {
        excluded: `store not used: project '${project}' is not listed in ${source}; using this machine's proofs only`,
      };
    return { url: url.href };
  } catch {
    throw new Error(`invalid store configuration from ${source}: expected a Postgres URL`);
  }
}

export function positiveDecimal(name: string) {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^\d+(\.\d+)?$/.test(value) || !(number > 0) || !Number.isFinite(number))
    throw new Error(`${name} must be a positive decimal number`);
  return number;
}

export function statePath() {
  const { PROOF_STATE_DIR, XDG_STATE_HOME, HOME } = process.env;
  const base =
    PROOF_STATE_DIR ||
    (XDG_STATE_HOME
      ? join(XDG_STATE_HOME, 'proof')
      : HOME
        ? join(HOME, '.local/state/proof')
        : undefined);
  if (!base) throw new Error('set PROOF_STATE_DIR, XDG_STATE_HOME or HOME for the proof store');
  return base;
}

export function redacted(value: string) {
  // An unencoded '/' or '?' moves a password into the path or query, so print neither.
  const url = new URL(value);
  return `${url.protocol}//${url.host}`;
}
