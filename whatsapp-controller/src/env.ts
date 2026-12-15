import fs from 'node:fs';
import path from 'node:path';

/** Load .env via Node 24 built-in process.loadEnvFile (no dotenv dependency). */
export function loadDotEnv(): void {
  const candidates = [path.resolve(process.cwd(), '.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const p = process as NodeJS.Process & { loadEnvFile?: (path?: string) => void };
      if (typeof p.loadEnvFile === 'function') {
        p.loadEnvFile(file);
        return;
      }
    } catch {
      /* fall through */
    }
  }
}
