import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  CONTAINER_WORKSPACE,
  LOCKFILES,
  PLANTED,
  SCANNER_IMAGE,
  SCANNER_VERSION,
  dockerArgs,
  explain,
  isInside,
  judgeGate,
  judgeScan,
  namesAdvisory,
  parseVersion,
  scannerArgs,
  versionArgs,
} from './osv-scan.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WORKFLOWS = resolve(ROOT, '.github/workflows')

const source = (lockfile, packages = 3, vulnerabilities = []) => ({
  source: { path: `${CONTAINER_WORKSPACE}/${lockfile}`, type: 'lockfile' },
  packages: Array.from({ length: packages }, (_, i) => ({
    package: { name: `p${i}`, version: '1.0.0', ecosystem: 'npm' },
    ...(i === 0 && vulnerabilities.length ? { vulnerabilities: vulnerabilities.map((id) => ({ id })) } : {}),
  })),
})
const report = (...sources) => JSON.stringify({ results: sources })
const whole = report(...LOCKFILES.map((lockfile) => source(lockfile)))
const ERROR = 'Error running vulnmatch/osvdev enricher: max retries exceeded: attempt 4: request failed\n'
// A scan by the pinned release, unless the case says which scanner answered.
const judged = (input) => judgeScan({ scannerVersion: SCANNER_VERSION, ...input })

describe('a scan counts only if it read every lockfile and finished the advisory lookup', () => {
  test('a finished scan that found nothing counts', () => {
    expect(judged({ exitCode: 0, output: '', resultsText: whole }).problems).toEqual([])
  })

  test('a finished scan that found something counts: exit 1 is not a broken scan', () => {
    const found = report(source(LOCKFILES[0], 3, ['GHSA-35jh-r3h4-6jhm']), source(LOCKFILES[1]), source(LOCKFILES[2]))
    expect(judged({ exitCode: 1, output: '', resultsText: found }).problems).toEqual([])
  })

  // Review of #270: the advisory service was out of reach, the scanner listed all three lockfiles
  // and every package with no findings, and exited 127. Nothing in the report shows it.
  test('a scan whose advisory lookup failed does not count, though its report looks clean and whole', () => {
    expect(judged({ exitCode: 127, output: ERROR, resultsText: whole }).problems).toEqual(['exit:127', 'logged'])
  })

  // A lookup that timed out partway keeps the findings it has and logs an error, and the scanner
  // then exits 1 for the findings, the same code as a finished scan.
  test('a scan that found something and logged an error does not count, though it exits 1', () => {
    const some = report(source(LOCKFILES[0], 3, ['GHSA-35jh-r3h4-6jhm']), source(LOCKFILES[1]), source(LOCKFILES[2]))
    expect(judged({ exitCode: 1, output: ERROR, resultsText: some }).problems).toEqual(['logged'])
  })

  test('anything printed is an error, on a scan that exits 0 too', () => {
    expect(judged({ exitCode: 0, output: 'something\n', resultsText: whole }).problems).toEqual(['logged'])
    expect(judged({ exitCode: 0, output: ' \n', resultsText: whole }).problems).toEqual([])
  })

  test.each([2, 125, 126, 127, 128, 129, 130, -1, null, undefined])('exit code %s is not a finished scan', (exitCode) => {
    expect(judged({ exitCode, output: '', resultsText: whole }).problems).toEqual([`exit:${exitCode ?? 'none'}`])
  })

  // Review of #262: since 2.8.1 a scan that cannot read one lockfile writes the other two.
  test('a scan that read two lockfiles out of three does not count', () => {
    const partial = report(source(LOCKFILES[0]), source(LOCKFILES[1]))
    const output = 'Error running javascript/packagelockjson extractor\nextraction failed on specified lockfile\n'
    expect(judged({ exitCode: 127, output, resultsText: partial }).problems).toEqual([
      'exit:127',
      'logged',
      'lockfile:mobile/package-lock.json',
    ])
    expect(judged({ exitCode: 0, output: '', resultsText: partial }).problems).toEqual(['lockfile:mobile/package-lock.json'])
  })

  test('each lockfile is looked for by its whole path, and needs packages', () => {
    const noRoot = report(source(LOCKFILES[1]), source(LOCKFILES[2]))
    expect(judged({ exitCode: 0, resultsText: noRoot }).problems).toEqual(['lockfile:package-lock.json'])
    const emptyMobile = report(source(LOCKFILES[0]), source(LOCKFILES[1]), source(LOCKFILES[2], 0))
    expect(judged({ exitCode: 0, resultsText: emptyMobile }).problems).toEqual(['lockfile:mobile/package-lock.json'])
    const elsewhere = JSON.stringify({ results: LOCKFILES.map((lockfile) => ({ source: { path: `/tmp/${lockfile}` }, packages: [{}] })) })
    expect(judged({ exitCode: 0, resultsText: elsewhere }).problems).toEqual(LOCKFILES.map((lockfile) => `lockfile:${lockfile}`))
  })

  test('no results, an empty file, and a file that is not a report do not count', () => {
    expect(judged({ exitCode: 0, resultsText: null }).problems).toEqual(['no-results'])
    expect(judged({ exitCode: 0, resultsText: '' }).problems).toEqual(['no-results'])
    expect(judged({ exitCode: 0, resultsText: '{ not json' }).problems).toEqual(['not-json'])
    expect(judged({ exitCode: 0, resultsText: '{"results":{}}' }).problems).toEqual(['not-json'])
    expect(judged({ exitCode: 0, resultsText: 'null' }).problems).toEqual(['not-json'])
    expect(judged({ exitCode: 0, resultsText: '{"results":[]}' }).problems).toEqual(LOCKFILES.map((lockfile) => `lockfile:${lockfile}`))
    expect(judged({ exitCode: 0, resultsText: '{"results":[null, 1, {"source":null}]}' }).problems).toHaveLength(3)
  })

  // Review of #270, P3: Docker picks the image by digest and ignores the tag beside it. Moving
  // SCANNER_VERSION and leaving the digest runs the old scanner, and no check of the labels
  // can see that. The scan asks the image itself.
  test('a scan by an image that is not the pinned release does not count, however clean', () => {
    expect(judgeScan({ scannerVersion: 'v2.8.0', exitCode: 0, output: '', resultsText: whole }).problems).toEqual(['version:v2.8.0'])
    expect(judgeScan({ scannerVersion: null, exitCode: 0, output: '', resultsText: whole }).problems).toEqual(['version:none'])
    expect(judgeScan({ exitCode: 0, output: '', resultsText: whole }).problems).toEqual(['version:none'])
    expect(judgeScan({ scannerVersion: SCANNER_VERSION.slice(1), exitCode: 0, resultsText: whole }).problems).toEqual([`version:${SCANNER_VERSION.slice(1)}`])
    expect(judgeScan({ scannerVersion: 'v2.8.0', exitCode: 127, output: ERROR, resultsText: whole }).problems).toEqual(['version:v2.8.0', 'exit:127', 'logged'])
  })

  // Review of #271, P3: a version question that got no answer (a failed pull, a probe that
  // timed out) was reported as an image of the wrong release, with advice to change the digest.
  test('no answer about the version is told from a wrong one, and only a wrong one blames the digest', () => {
    const [none] = judgeScan({ scannerVersion: null, exitCode: 0, resultsText: whole }).problems
    const [stale] = judgeScan({ scannerVersion: 'v2.8.0', exitCode: 0, resultsText: whole }).problems
    expect(explain(none)).not.toBe(explain(stale))
    expect(explain(none)).toMatch(/could not be read/)
    expect(explain(none)).toMatch(/nothing here shows the digest is wrong/)
    expect(explain(none)).not.toMatch(/says it is/)
    expect(explain(stale)).toMatch(/says it is v2\.8\.0, not /)
    expect(explain(stale)).toMatch(/the digest in scripts\/osv-scan\.mjs is not that release's/)
  })

  test('every problem a scan can have is explained in words', () => {
    const all = judgeScan({ scannerVersion: null, exitCode: 127, output: ERROR, resultsText: report(source(LOCKFILES[0])) }).problems
    expect(all).toEqual(['version:none', 'exit:127', 'logged', 'lockfile:command-center/package-lock.json', 'lockfile:mobile/package-lock.json'])
    for (const problem of [...all, 'no-results', 'not-json']) expect(explain(problem), problem).not.toBe(problem)
  })

  test('it reports what the scan read', () => {
    expect(judged({ exitCode: 0, resultsText: whole }).read).toEqual(
      LOCKFILES.map((lockfile) => ({ path: `${CONTAINER_WORKSPACE}/${lockfile}`, packages: 3 })),
    )
  })
})

describe('how the scanner is run', () => {
  test('with every package listed, only errors printed, and each lockfile named', () => {
    const args = scannerArgs('new-results.json')
    expect(args).toContain('--all-packages')
    expect(args).toContain('--verbosity=error')
    expect(args).toContain('--format=json')
    expect(args).toContain('--output-file=/github/home/new-results.json')
    expect(args.filter((arg) => arg.startsWith('--lockfile='))).toEqual(LOCKFILES.map((lockfile) => `--lockfile=${lockfile}`))
  })

  test('the checkout is read-only, the results folder is the only place it can write, and the scanner is the entry point', () => {
    const args = dockerArgs({ workspace: '/home/runner/work/polaris/polaris', resultsDir: '/home/runner/work/_temp/_github_home', resultsName: 'old-results.json' })
    expect(args).toContain('--volume=/home/runner/work/polaris/polaris:/github/workspace:ro')
    expect(args.filter((arg) => arg.startsWith('--volume='))).toHaveLength(2)
    expect(args).toContain('--volume=/home/runner/work/_temp/_github_home:/github/home')
    expect(args).toContain('--entrypoint=osv-scanner')
    expect(args).not.toContain('--network=none')
    expect(args.indexOf(SCANNER_IMAGE)).toBeLessThan(args.indexOf('scan'))
    expect(dockerArgs({ workspace: '/w', resultsDir: '/r', resultsName: 'x.json', noNetwork: true })).toContain('--network=none')
  })

  test('the image is asked for its version with no network and nothing mounted', () => {
    const args = versionArgs()
    expect(args).toContain('--network=none')
    expect(args).toContain('--entrypoint=osv-scanner')
    expect(args.some((arg) => arg.startsWith('--volume'))).toBe(false)
    expect(args.slice(-2)).toEqual([SCANNER_IMAGE, '--version'])
  })

  test('the version is read from what the scanner prints, as a tag', () => {
    // What the 2.8.1 action image prints, then what the 2.8.1 release binary prints.
    expect(parseVersion('osv-scanner version: 2.8.1_GHAction\nosv-scalibr version: 0.5.4\ncommit: 1ee9155198d8701459969e99cf07c9520a7f2111\n')).toBe('v2.8.1')
    expect(parseVersion('osv-scanner version: 2.8.0_GHAction\n')).toBe('v2.8.0')
    expect(parseVersion('osv-scanner version: 2.8.1_Other\n')).toBe('v2.8.1_Other')
    expect(parseVersion('osv-scanner version: 2.8.1\nosv-scalibr version: 0.5.4\ncommit: 1ee9155198d8701459969e99cf07c9520a7f2111\n')).toBe('v2.8.1')
    expect(parseVersion('osv-scanner version: 2.8.1\r\n')).toBe('v2.8.1')
    expect(parseVersion('osv-scalibr version: 0.5.4\n')).toBe(null)
    expect(parseVersion('osv-scanner version:\n')).toBe(null)
    expect(parseVersion('')).toBe(null)
    expect(parseVersion(null)).toBe(null)
    expect(parseVersion(undefined)).toBe(null)
  })

  test('a results path inside the checkout is told from one outside it', () => {
    expect(isInside('/work/repo', '/work/repo/new-results.json')).toBe(true)
    expect(isInside('/work/repo', '/work/repo/a/b.json')).toBe(true)
    expect(isInside('/work/repo', '/work/repo')).toBe(true)
    expect(isInside('/work/repo', '/work/repo/../_temp/x.json')).toBe(false)
    expect(isInside('/work/repo', '/work/repo-other/x.json')).toBe(false)
    expect(isInside('/work/repo', '/work/_temp/_github_home/x.json')).toBe(false)
  })
})

describe('the verdict of the pull request gate', () => {
  const ADVISORY = 'GHSA-35jh-r3h4-6jhm'
  const planted = report(source(LOCKFILES[0], 3, [ADVISORY]), source(LOCKFILES[1]), source(LOCKFILES[2]))
  const gate = (over) =>
    judgeGate({
      expect: 'none',
      oldOutcome: 'success',
      newOutcome: 'success',
      newProblems: '',
      reportOutcome: 'success',
      advisory: ADVISORY,
      oldResultsText: whole,
      newResultsText: whole,
      ...over,
    }).ok

  test('the gate passes on two finished scans with nothing new, and on nothing else', () => {
    expect(gate({})).toBe(true)
    expect(gate({ reportOutcome: 'failure' })).toBe(false)
    expect(gate({ reportOutcome: 'skipped' })).toBe(false)
    expect(gate({ newOutcome: 'failure', newProblems: 'exit:127 logged', reportOutcome: 'skipped' })).toBe(false)
    expect(gate({ oldOutcome: 'failure', reportOutcome: 'skipped' })).toBe(false)
    // Even if the reporter somehow ran and said nothing was new.
    expect(gate({ newOutcome: 'failure', newProblems: 'exit:127 logged', reportOutcome: 'success' })).toBe(false)
    expect(gate({ expect: 'something else' })).toBe(false)
    expect(gate({ expect: undefined })).toBe(false)
  })

  test('self-test, planted advisory: the reporter must fail, on the head and not the base', () => {
    const introduced = { expect: 'introduced', reportOutcome: 'failure', newResultsText: planted }
    expect(gate(introduced)).toBe(true)
    expect(gate({ ...introduced, reportOutcome: 'success' })).toBe(false)
    expect(gate({ ...introduced, newResultsText: whole })).toBe(false)
    expect(gate({ ...introduced, oldResultsText: planted })).toBe(false)
    expect(gate({ ...introduced, newOutcome: 'failure', newProblems: 'no-results' })).toBe(false)
  })

  test('self-test, unreadable lockfile: the head scan is refused for that lockfile alone, and the reporter does not run', () => {
    const incomplete = {
      expect: 'incomplete',
      newOutcome: 'failure',
      newProblems: 'exit:127 logged lockfile:mobile/package-lock.json',
      reportOutcome: 'skipped',
    }
    expect(gate(incomplete)).toBe(true)
    expect(gate({ ...incomplete, newProblems: 'logged lockfile:mobile/package-lock.json exit:127' })).toBe(true)
    // Review of #270, P2: a head scan that wrote nothing is refused too, but did not write the
    // partial report this case exists for.
    expect(gate({ ...incomplete, newProblems: 'exit:127 logged no-results' })).toBe(false)
    expect(gate({ ...incomplete, newProblems: 'no-results' })).toBe(false)
    expect(gate({ ...incomplete, newProblems: '' })).toBe(false)
    expect(gate({ ...incomplete, newProblems: 'exit:127 logged' })).toBe(false)
    expect(gate({ ...incomplete, newProblems: `${incomplete.newProblems} lockfile:package-lock.json` })).toBe(false)
    expect(gate({ ...incomplete, newOutcome: 'success', newProblems: '', reportOutcome: 'success' })).toBe(false)
    expect(gate({ ...incomplete, reportOutcome: 'success' })).toBe(false)
    expect(gate({ ...incomplete, oldOutcome: 'failure' })).toBe(false)
  })

  test('self-test, failed lookup: the head scan read every lockfile and is refused all the same', () => {
    const unchecked = { expect: 'unchecked', newOutcome: 'failure', newProblems: 'exit:127 logged', reportOutcome: 'skipped' }
    expect(gate(unchecked)).toBe(true)
    // Accepted as a clean scan: what the gate did before.
    expect(gate({ ...unchecked, newOutcome: 'success', newProblems: '', reportOutcome: 'success' })).toBe(false)
    // Refused, but because it read too little: not the case this is for.
    expect(gate({ ...unchecked, newProblems: 'exit:127 logged lockfile:mobile/package-lock.json' })).toBe(false)
    expect(gate({ ...unchecked, newProblems: 'exit:127 logged no-results' })).toBe(false)
    expect(gate({ ...unchecked, reportOutcome: 'failure' })).toBe(false)
  })

  test('each planted case is one judgeScan can produce', () => {
    const partial = report(source(LOCKFILES[0]), source(LOCKFILES[1]))
    expect(judged({ exitCode: 127, output: ERROR, resultsText: partial }).problems).toEqual(PLANTED.incomplete)
    expect(judged({ exitCode: 127, output: ERROR, resultsText: whole }).problems).toEqual(PLANTED.unchecked)
  })

  test('an advisory is found by id, anywhere in a report', () => {
    expect(namesAdvisory(planted, ADVISORY)).toBe(true)
    expect(namesAdvisory(whole, ADVISORY)).toBe(false)
    expect(namesAdvisory(null, ADVISORY)).toBe(false)
    expect(namesAdvisory('{ not json', ADVISORY)).toBe(false)
    expect(namesAdvisory(JSON.stringify({ note: ADVISORY }), ADVISORY)).toBe(false)
  })
})

// Dependabot moves the reporter action's pin in the workflows; the scanner image is pinned in
// osv-scan.mjs, where it cannot reach. A reporter one release ahead of the scanner fails here.
// These compare the version labels only: this suite stays offline, so it cannot tell whether a
// digest or a commit is the release its label says. For the image, every scan asks (see
// PROBLEMS.version). The reporter's commit and its label are Dependabot's to move, together.
describe('the scanner and the reporter are labelled as the same release', () => {
  const workflows = readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith('.yml'))
    .map((name) => ({ name, text: readFileSync(resolve(WORKFLOWS, name), 'utf8') }))
  const uses = workflows.flatMap(({ name, text }) =>
    [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(google\/osv-scanner-action\S*)@(\S+)\s*#\s*(\S+)\s*$/gm)].map((m) => ({
      name,
      action: m[1],
      sha: m[2],
      version: m[3],
    })),
  )

  test('the image is pinned by digest, and labelled with the scanner version', () => {
    expect(SCANNER_IMAGE).toMatch(new RegExp(`^ghcr\\.io/google/osv-scanner-action:${SCANNER_VERSION.replaceAll('.', '\\.')}@sha256:[0-9a-f]{64}$`))
  })

  test('every reporter step is pinned to a commit, labelled with the scanner version', () => {
    expect(uses.length).toBeGreaterThanOrEqual(2)
    for (const use of uses) {
      expect(use.sha, `${use.name}: ${use.action}`).toMatch(/^[0-9a-f]{40}$/)
      expect(use.version, `${use.name}: ${use.action} is at ${use.version}, the scanner in scripts/osv-scan.mjs at ${SCANNER_VERSION}`).toBe(SCANNER_VERSION)
    }
  })

  test('no workflow runs the scanner through the upstream action, which hides its exit code', () => {
    const scanners = workflows.filter(({ text }) => /uses:\s*google\/osv-scanner-action(?!\/osv-reporter-action@)/.test(text))
    expect(scanners.map(({ name }) => name)).toEqual([])
    expect(uses.every((use) => use.action === 'google/osv-scanner-action/osv-reporter-action')).toBe(true)
  })

  test('both scan workflows run this script, and no other mentions the scanner action', () => {
    const callers = workflows.filter(({ text }) => /osv-scan\.mjs/.test(text) && /\bscan --results\b/.test(text)).map(({ name }) => name)
    expect(callers.sort()).toEqual(['osv-diff.yml', 'osv.yml'])
  })
})
