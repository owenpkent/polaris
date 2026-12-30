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
  // All three are set here, and only the one under test is short. A token the test inherits (the
  // updater runs test:fast with the operator's environment) would otherwise be checked first and
  // answer for it: a short CC_API_TOKEN failed this test before the new daemon ever started.
  const fixture = { CC_API_TOKEN: 'a'.repeat(32), CC_MCP_TOKEN: 'too-short', CC_MCP_READONLY_TOKEN: 'r'.repeat(32) };
  const before = Object.fromEntries(Object.keys(fixture).map((name) => [name, process.env[name]]));
  Object.assign(process.env, fixture);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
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
