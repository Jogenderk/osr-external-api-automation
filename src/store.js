import fs from 'node:fs';
import path from 'node:path';
import { APIS_DIR, CONFIG_FILE, ENV_FILE } from './paths.js';
import { validateApi } from './validate.js';

export function loadEnvFile() {
  if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
}

export function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

export const slugify = (s) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'api';

/** Load every apis/*.json (recursive), sorted by `order` then file name. Invalid files are reported, not thrown. */
export function loadApis() {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.json') && !e.name.startsWith('_')) files.push(p);
    }
  };
  if (fs.existsSync(APIS_DIR)) walk(APIS_DIR);

  const apis = files.map((file) => {
    const rel = path.relative(APIS_DIR, file).replaceAll('\\', '/');
    try {
      const def = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { file: rel, def, errors: validateApi(def) };
    } catch (e) {
      return { file: rel, def: null, errors: [`Invalid JSON: ${e.message}`] };
    }
  });
  return apis.sort((a, b) =>
    (a.def?.order ?? 1000) - (b.def?.order ?? 1000) || a.file.localeCompare(b.file));
}

export function findApi(apis, key) {
  const k = key.toLowerCase();
  return apis.find((a) =>
    a.file.toLowerCase() === k || a.file.toLowerCase() === `${k}.json` ||
    slugify(a.def?.name ?? '') === slugify(key) || a.def?.name?.toLowerCase() === k);
}

export function saveApi(def, { overwrite = false, file } = {}) {
  const errors = validateApi(def);
  if (errors.length) throw new Error(`Invalid API definition:\n- ${errors.join('\n- ')}`);
  const rel = file ?? `${slugify(def.name)}.json`;
  const target = path.resolve(APIS_DIR, rel);
  if (!target.startsWith(APIS_DIR + path.sep)) throw new Error('file must be inside the apis/ directory');
  if (fs.existsSync(target) && !overwrite) {
    throw new Error(`apis/${rel} already exists (pass overwrite=true to replace it)`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(def, null, 2)}\n`);
  return path.relative(APIS_DIR, target).replaceAll('\\', '/');
}
