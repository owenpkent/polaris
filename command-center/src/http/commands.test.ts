// `cc serve` handed an env token that is too short: one line on stderr, the app closed, exit
// code 1, and nothing listens. The daemon's own start is covered by its try block (daemon.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from '../app.ts';
import { commands } from './commands.ts';

test('serve refuses a short env token with one line, closes the app, and never listens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-serve-token-'));
  const before = process.env.CC_MCP_TOKEN;
  process.env.CC_MCP_TOKEN = 'too-short';
  t.after(() => {
    if (before === undefined) delete process.env.CC_MCP_TOKEN;
    else process.env.CC_MCP_TOKEN = before;
    rmSync(dir, { recursive: true, force: true });
  });

  let closed = 0;
  const app = {
    config: { dbPath: join(dir, 'polaris.db') },
    close: () => {
      closed += 1;
    },
  } as unknown as App;
  const out: string[] = [];
  const err: string[] = [];
  const serve = commands.find((c) => c.name === 'serve');
  assert.ok(serve);

  const code = await serve.run([], { openApp: () => app, stdout: (s) => out.push(s), stderr: (s) => err.push(s) });

  assert.equal(code, 1);
  assert.equal(closed, 1);
  assert.equal(err.length, 1);
  assert.match(err[0], /^CC_MCP_TOKEN must be at least 32 characters long\./);
  assert.ok(!err[0].includes('too-short'));
  assert.deepEqual(out, []);
});
