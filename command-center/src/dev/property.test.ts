// `check` in property.ts is how every property test runs fast-check. Since fast-check 5 a
// property runs asynchronously, so a `check(` that is not awaited lets its test pass whatever the
// property finds. The first test here reads the property files and fails on such a call; the
// others hold what a failure must say, which the nightly run's issue is built from
// (scripts/property-failure-summary.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { check, RUNS, SEED } from './property.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

/** Every property test file of the server and of the dashboard. */
function propertyFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.property\.test\.(ts|js|jsx)$/.test(entry.name)) found.push(full);
    }
  };
  walk(join(repoRoot, 'command-center', 'src'));
  walk(join(repoRoot, 'src'));
  return found.sort();
}

/** The calls in `source` that start a property and drop its promise, as `line: text`. */
export function unawaitedRuns(source: string): string[] {
  const bad: string[] = [];
  source.split(/\r?\n/).forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, '');
    for (const match of code.matchAll(/(?<![.\w])(?:check|fc\.assert)\(/g)) {
      const before = code.slice(0, match.index);
      // Awaited or returned. An arrow function returns it too, but only a named one counts (a
      // wrapper such as `const check = (arb, prop) => fc.assert(...)`, whose own calls are then
      // checked): a callback's promise is dropped by whatever calls it, forEach for one.
      if (/(?:\bawait|\breturn)\s*$/.test(before)) continue;
      if (/^\s*(?:export\s+)?const\s+\w+\s*=\s*(?:async\s*)?(?:\([^()]*\)|\w+)\s*=>\s*$/.test(before)) continue;
      bad.push(`${i + 1}: ${line.trim()}`);
    }
  });
  return bad;
}

test('every property run is awaited or returned, in every property test file', () => {
  const files = propertyFiles();
  assert.ok(files.length >= 10, `found ${files.length} property test files`);
  const problems = files.flatMap((file) => unawaitedRuns(readFileSync(file, 'utf8')).map((p) => `${relative(repoRoot, file)}:${p}`));
  assert.deepEqual(problems, [], 'a property that is not awaited cannot fail its test');
});

test('unawaitedRuns: finds a dropped run, a callback included, and passes an awaited, returned, or named-wrapper one', () => {
  assert.deepEqual(unawaitedRuns('  check(arb, (v) => {'), ['1: check(arb, (v) => {']);
  assert.deepEqual(unawaitedRuns('  fc.assert(fc.property(arb, f));'), ['1: fc.assert(fc.property(arb, f));']);
  assert.deepEqual(unawaitedRuns('  void check(arb, f);'), ['1: void check(arb, f);']);
  assert.deepEqual(unawaitedRuns('  await check(arb, (v) => {'), []);
  assert.deepEqual(unawaitedRuns('  return check(arb, f);'), []);
  assert.deepEqual(unawaitedRuns('const check = (arb, prop) => fc.assert(fc.asyncProperty(arb, prop), {})'), []);
  assert.deepEqual(unawaitedRuns('    await fc.assert(fc.asyncProperty(a, async (x) => {'), []);
  // Review of #266: a callback returns the promise to a caller that drops it, and the test passes.
  assert.deepEqual(unawaitedRuns('  arbs.forEach((arb) => check(arb, prop));'), ['1: arbs.forEach((arb) => check(arb, prop));']);
  assert.deepEqual(unawaitedRuns('  arbs.map(arb => fc.assert(fc.property(arb, f)));'), ['1: arbs.map(arb => fc.assert(fc.property(arb, f)));']);
  // A callback whose caller does keep the promise is flagged all the same, since the text cannot
  // tell the two apart: write `(arb) => { return check(arb, prop); }` there.
  assert.deepEqual(unawaitedRuns('  await Promise.all(arbs.map((arb) => check(arb, prop)));'), ['1: await Promise.all(arbs.map((arb) => check(arb, prop)));']);
  assert.deepEqual(unawaitedRuns('  await Promise.all(arbs.map((arb) => { return check(arb, prop); }));'), []);
  assert.deepEqual(unawaitedRuns('export const run = async (arb) => check(arb, prop);'), []);
  // Not a run: a comment, another function whose name ends the same way, a method.
  assert.deepEqual(unawaitedRuns('  // check(arb, f) must be awaited'), []);
  assert.deepEqual(unawaitedRuns('  recheck(arb); store.check(1);'), []);
});

test('check: a property that holds resolves', async () => {
  let runs = 0;
  await check(fc.integer(), () => { runs++; });
  assert.equal(runs, RUNS);
});

test('check: a property that fails rejects, naming the seed, the path, the shrunk input, and the error', async () => {
  await assert.rejects(
    check(fc.integer({ min: 0, max: 1000 }), (n) => { if (n > 37) throw new Error(`too big: ${n}`); }),
    (err: Error) => {
      const [first, ...rest] = err.message.split('\n');
      const replay = /^property failed: seed=(-?\d+) path=([\d:]+)$/.exec(first);
      assert.ok(replay, first);
      assert.equal(Number(replay[1]), SEED);
      const report = rest.join('\n');
      assert.match(report, /Counterexample: \[38\]/, 'shrunk to the smallest failing input');
      assert.match(report, /too big: 38/);
      return true;
    },
  );
});
