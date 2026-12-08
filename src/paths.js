import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The API_* variables point the engine at another workspace (used by the self-tests and by CI) without touching the real one.
const fromEnv = (name, fallback) => (process.env[name] ? path.resolve(process.env[name]) : fallback);

export const APIS_DIR = fromEnv('API_APIS_DIR', path.join(ROOT, 'apis'));
export const CONFIG_FILE = fromEnv('API_CONFIG_FILE', path.join(ROOT, 'config', 'config.json'));
export const DEFAULTS_FILE = fromEnv('API_DEFAULTS_FILE', path.join(ROOT, 'config', 'defaults.json'));   // what the user chose as the default in the viewer (src/assertion-sets.js)
export const REPORTS_DIR = fromEnv('API_REPORTS_DIR', path.join(ROOT, 'reports'));
export const ENV_FILE = fromEnv('API_ENV_FILE', path.join(ROOT, '.env'));
