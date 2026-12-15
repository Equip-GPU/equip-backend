/**
 * Loads the repository-root `.env` for CLI scripts (non-overriding: variables already present in the
 * process environment win). Never prints values.
 */
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT_DIR = fileURLToPath(new URL('../../../', import.meta.url));
export const ROOT_ENV_PATH = `${REPO_ROOT_DIR}.env`;

/** Resolves a repository-relative path (e.g. certs/supabase-ca.crt) independent of the working directory. */
export const resolveFromRepoRoot = (p: string): string => (isAbsolute(p) ? p : `${REPO_ROOT_DIR}${p}`);

export function loadRootEnv(path = ROOT_ENV_PATH): boolean {
  if (!existsSync(path)) return false;
  process.loadEnvFile(path);
  return true;
}
