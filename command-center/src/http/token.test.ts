import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIN_ENV_TOKEN_LENGTH, resolveTokens } from './token.ts';

// Obviously fake env tokens, each at least MIN_ENV_TOKEN_LENGTH characters.
const ENV_API = 'fake-api-env-token-'.repeat(2);
const ENV_MCP = 'fake-mcp-env-token-'.repeat(2);
const ENV_RO = 'fake-readonly-env-token-'.repeat(2);

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'cc-token-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('creates all three token files on first use when no env vars are set', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'polaris.db');
    const tokens = resolveTokens(dbPath, {});
    assert.equal(typeof tokens.api, 'string');
    assert.equal(typeof tokens.mcp, 'string');
    assert.equal(typeof tokens.mcpReadonly, 'string');
    assert.ok(tokens.api.length > 0);
    assert.ok(tokens.mcp.length > 0);
    assert.ok(tokens.mcpReadonly.length > 0);

    assert.equal(readFileSync(join(dir, 'api-token'), 'utf8'), tokens.api);
    assert.equal(readFileSync(join(dir, 'mcp-token'), 'utf8'), tokens.mcp);
    assert.equal(readFileSync(join(dir, 'mcp-readonly-token'), 'utf8'), tokens.mcpReadonly);
  });
});

test('the three generated tokens are distinct from each other', () => {
  withTempDir((dir) => {
    const tokens = resolveTokens(join(dir, 'db.sqlite'), {});
    assert.notEqual(tokens.api, tokens.mcp);
    assert.notEqual(tokens.api, tokens.mcpReadonly);
    assert.notEqual(tokens.mcp, tokens.mcpReadonly);
  });
});

test('a generated token is 32 random bytes, base64url-encoded (43 chars, no padding)', () => {
  withTempDir((dir) => {
    const tokens = resolveTokens(join(dir, 'db.sqlite'), {});
    for (const t of [tokens.api, tokens.mcp, tokens.mcpReadonly]) {
      assert.equal(t.length, 43);
      assert.match(t, /^[A-Za-z0-9_-]+$/);
    }
  });
});

test('reuses an existing token file instead of generating a new one', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    const first = resolveTokens(dbPath, {});
    const second = resolveTokens(dbPath, {});
    assert.equal(first.api, second.api);
    assert.equal(first.mcp, second.mcp);
    assert.equal(first.mcpReadonly, second.mcpReadonly);
  });
});

test('an env var takes priority over an existing file and is not written to disk', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    // First create a file-backed token.
    const first = resolveTokens(dbPath, {});
    // Now resolve again with an explicit env override for just the api token.
    const second = resolveTokens(dbPath, { CC_API_TOKEN: ENV_API });
    assert.equal(second.api, ENV_API);
    // The other two are unaffected and still reused from disk.
    assert.equal(second.mcp, first.mcp);
    assert.equal(second.mcpReadonly, first.mcpReadonly);
    // The on-disk api-token file was never overwritten with the env value.
    assert.equal(readFileSync(join(dir, 'api-token'), 'utf8'), first.api);
  });
});

test('each env var independently overrides only its own token', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    const tokens = resolveTokens(dbPath, {
      CC_API_TOKEN: ENV_API,
      CC_MCP_TOKEN: ENV_MCP,
      CC_MCP_READONLY_TOKEN: ENV_RO,
    });
    assert.deepEqual(tokens, { api: ENV_API, mcp: ENV_MCP, mcpReadonly: ENV_RO });
  });
});

test('an empty string env var is treated as unset and falls through to a generated/file token', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    const tokens = resolveTokens(dbPath, { CC_API_TOKEN: '' });
    assert.ok(tokens.api.length > 0);
    assert.notEqual(tokens.api, '');
  });
});

test('an existing but empty token file is treated as missing and regenerated', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    // Pre-create the directory and an empty (whitespace-only) file.
    resolveTokens(dbPath, { CC_API_TOKEN: ENV_API }); // ensures the dir exists
    writeFileSync(join(dir, 'mcp-token'), '   \n', 'utf8');
    const tokens = resolveTokens(dbPath, {});
    assert.ok(tokens.mcp.trim().length > 0);
    assert.notEqual(tokens.mcp, '');
  });
});

test('tokens are resolved relative to the directory containing the db path, not the db path itself', () => {
  withTempDir((dir) => {
    const nested = join(dir, 'nested', 'sub');
    const dbPath = join(nested, 'polaris.db');
    const tokens = resolveTokens(dbPath, {});
    assert.equal(readFileSync(join(nested, 'api-token'), 'utf8'), tokens.api);
  });
});

test('resolveTokens creates the directory if it does not exist yet', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'does', 'not', 'exist', 'yet', 'db.sqlite');
    const tokens = resolveTokens(dbPath, {});
    assert.ok(tokens.api.length > 0);
  });
});

test('two calls return the same token and a pre-existing file is read, not replaced', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'polaris.db');
    writeFileSync(join(dir, 'mcp-token'), 'already-here', 'utf8');
    const first = resolveTokens(dbPath, {});
    const second = resolveTokens(dbPath, {});
    assert.deepEqual(second, first);
    assert.equal(first.mcp, 'already-here');
    assert.equal(readFileSync(join(dir, 'mcp-token'), 'utf8'), 'already-here');
    assert.equal(readFileSync(join(dir, 'api-token'), 'utf8').trim(), first.api);
  });
});

test('an env token shorter than the minimum throws, naming the variable and the minimum but not the value', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    const secret = 'short-secret-value';
    for (const name of ['CC_API_TOKEN', 'CC_MCP_TOKEN', 'CC_MCP_READONLY_TOKEN']) {
      assert.throws(
        () => resolveTokens(dbPath, { [name]: secret }),
        (e: Error) => {
          assert.ok(e.message.includes(name));
          assert.ok(e.message.includes(String(MIN_ENV_TOKEN_LENGTH)));
          assert.ok(!e.message.includes(secret));
          return true;
        },
      );
    }
  });
});

test('an env token of exactly the minimum length is accepted, and one character fewer is not', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'db.sqlite');
    const exact = 'a'.repeat(MIN_ENV_TOKEN_LENGTH);
    assert.equal(resolveTokens(dbPath, { CC_API_TOKEN: exact }).api, exact);
    assert.throws(() => resolveTokens(dbPath, { CC_API_TOKEN: exact.slice(1) }), /CC_API_TOKEN/);
  });
});

test('the minimum does not apply to the generated file path, and generated tokens meet it', () => {
  withTempDir((dir) => {
    const tokens = resolveTokens(join(dir, 'db.sqlite'), {});
    assert.ok(tokens.api.length >= MIN_ENV_TOKEN_LENGTH);
  });
});
