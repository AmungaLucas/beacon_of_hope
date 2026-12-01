// Minimal .env loader — merges KEY=VALUE pairs from a file without a dependency.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export function loadEnvFile(overrideFile) {
  const candidates = [
    overrideFile,
    process.env.APP_ENV_FILE,
    path.join(process.cwd(), '.env'),
  ].filter(Boolean);
  const loaded = {};
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/);
      if (!match) continue;
      let value = match[2].trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      )
        value = value.slice(1, -1);
      if (!(match[1] in process.env)) loaded[match[1]] = value;
    }
  }
  return loaded;
}
