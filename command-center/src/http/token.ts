// Local API bearer tokens: three independent tokens, one per trust boundary (see ApiTokens in
// types.ts for why). Each is CC_*_TOKEN if set, else a 32-byte random base64url token persisted
// in its own file next to the database (created on first use, restrictive permissions where the
// OS supports them). Never logged except via `serve --show-token`.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ApiTokens } from './types.ts';

/** Shortest token a server accepts from an environment variable. Generated file tokens are 43 characters. */
export const MIN_ENV_TOKEN_LENGTH = 32;

const ENV_TOKEN_NAMES = ['CC_API_TOKEN', 'CC_MCP_TOKEN', 'CC_MCP_READONLY_TOKEN'] as const;

function resolveOneToken(dir: string, envValue: string | undefined, filename: string): string {
  if (envValue) return envValue;
  const file = join(dir, filename);
  const readExisting = (): string => {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw e;
    }
  };
  const existing = readExisting();
  if (existing) return existing;
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(32).toString('base64url');
  try {
    // 'wx' fails if the file exists, so two processes cannot both create it. mode 0o600 is honored
    // on POSIX; Windows has no equivalent bit but the call is harmless.
    writeFileSync(file, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return token;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // Another process created it first: use what it wrote. An empty file is replaced.
    const other = readExisting();
    if (other) return other;
    writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
    return token;
  }
}

export function resolveTokens(dbPath: string, env: NodeJS.ProcessEnv = process.env): ApiTokens {
  const dir = dirname(dbPath);
  return {
    api: resolveOneToken(dir, env.CC_API_TOKEN, 'api-token'),
    mcp: resolveOneToken(dir, env.CC_MCP_TOKEN, 'mcp-token'),
    mcpReadonly: resolveOneToken(dir, env.CC_MCP_READONLY_TOKEN, 'mcp-readonly-token'),
  };
}

/**
 * The tokens for a process that is about to serve them: the daemon and `cc serve`. An env token
 * with fewer than MIN_ENV_TOKEN_LENGTH characters, not counting whitespace at either end, is
 * refused here, before anything listens. The message names the variable and never the value.
 *
 * A process that only presents a token (the updater's health check) calls resolveTokens, which
 * reads whatever is configured. Refusing there would add nothing: the server has already refused
 * to start, and says why.
 */
export function resolveServerTokens(dbPath: string, env: NodeJS.ProcessEnv = process.env): ApiTokens {
  for (const name of ENV_TOKEN_NAMES) {
    const value = env[name];
    if (value && value.trim().length < MIN_ENV_TOKEN_LENGTH) {
      throw new Error(
        `${name} must be at least ${MIN_ENV_TOKEN_LENGTH} characters long. Unset ${name} to use the generated token, or set a longer random value.`,
      );
    }
  }
  return resolveTokens(dbPath, env);
}
