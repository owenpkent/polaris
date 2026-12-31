// The one place that runs OSV-Scanner for CI, and decides whether a scan counts. Used by the
// pull request gate (.github/workflows/osv-diff.yml) and the weekly full scan (osv.yml).
//
//   node scripts/osv-scan.mjs scan --results <absolute path> [--no-network]
//   node scripts/osv-scan.mjs judge        (osv-diff.yml's last step; reads its environment)
//
// A scan counts only if the scanner read all three lockfiles and finished checking them against
// the advisory database. That cannot be read off the report alone: a scan whose advisory lookup
// failed writes every lockfile and every package with no findings, exactly like a clean one. It
// cannot be read off "the step failed" either, because the scanner exits 1 when it finds
// something, which is not a broken scan. So the scanner is run here directly, not through
// google/osv-scanner-action, which gives a workflow neither the exit code nor the output:
//
// - the exit code must be 0 (nothing found) or 1 (something found). 127 is "an error was
//   logged", 128 no packages, 129 an API failure, 130 a bad config file;
// - the scanner must have printed nothing. It runs with --verbosity=error, where the only thing
//   it prints is an error, and it exits 1, not 127, when it found something and logged an error
//   as well (a lookup that timed out partway keeps the findings it has), so the exit code alone
//   does not cover that case;
// - the results, written with --all-packages so that every package of every source is listed,
//   must name each lockfile as a source with packages in it. Since 2.8.1 a scan that cannot
//   read one lockfile still writes the others;
// - the image must say it is SCANNER_VERSION when asked (`--version`). Docker picks the image
//   by its digest and ignores the tag beside it, so a digest left behind when the version was
//   moved would run the old scanner under the new name.
//
// `scan` exits 0 when the scan counts, whatever it found, and 1 when it does not; what was wrong
// goes to the step output `problems` (see PROBLEMS below). The results file is written outside
// the checkout, and the checkout is mounted read-only, so nothing in the scanned tree can reach
// it. --no-network is for the self-test: the lockfiles are read and the lookup then fails.
//
// The scanner is the image the upstream action runs, pinned by digest. Dependabot moves the
// reporter action in the workflows but cannot move this pin: when it does, osv-scan.test.js
// fails until SCANNER_VERSION here is moved to the same release, and every scan then fails
// until the digest is that release's too (CONTRIBUTING.md, Gates, has the command).
import { spawnSync } from 'node:child_process'
import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SCANNER_VERSION = 'v2.8.1'
export const SCANNER_IMAGE = `ghcr.io/google/osv-scanner-action:${SCANNER_VERSION}@sha256:126ac5c936e5bb0180f012faec3e6916e57fcf505dc333c6b5024fa9f7c19de9`

// What every scan must have read. Gradle is not scanned; Capacitor pins the Android versions.
export const LOCKFILES = ['package-lock.json', 'command-center/package-lock.json', 'mobile/package-lock.json']

// Where the checkout and the results folder are inside the container. They are the paths a
// Docker container action gets, so the reporter action reads the same file names in the results.
export const CONTAINER_WORKSPACE = '/github/workspace'
export const CONTAINER_RESULTS = '/github/home'

// What `scan` can find wrong, as written to the `problems` output (space separated, in this
// order).
export const PROBLEMS = {
  version: (version) => `version:${version ?? 'none'}`, // the image is not SCANNER_VERSION
  exit: (code) => `exit:${code ?? 'none'}`, // the scanner did not exit 0 or 1
  logged: 'logged', // the scanner printed an error
  noResults: 'no-results', // no results file, an empty one, or something that is not a plain file
  notJson: 'not-json', // the results are not a scanner report
  lockfile: (path) => `lockfile:${path}`, // the results do not list this lockfile with packages
}

export function scannerArgs(resultsName, lockfiles = LOCKFILES) {
  return [
    'scan',
    'source',
    '--format=json',
    '--all-packages',
    '--verbosity=error',
    `--output-file=${CONTAINER_RESULTS}/${resultsName}`,
    ...lockfiles.map((lockfile) => `--lockfile=${lockfile}`),
  ]
}

export function dockerArgs({ workspace, resultsDir, resultsName, noNetwork = false }) {
  return [
    'run',
    '--rm',
    ...(noNetwork ? ['--network=none'] : []),
    '--entrypoint=osv-scanner',
    `--volume=${workspace}:${CONTAINER_WORKSPACE}:ro`,
    `--volume=${resultsDir}:${CONTAINER_RESULTS}`,
    `--workdir=${CONTAINER_WORKSPACE}`,
    SCANNER_IMAGE,
    ...scannerArgs(resultsName),
  ]
}

// Asks the image which scanner it holds. No network and no folders: it only prints.
export function versionArgs() {
  return ['run', '--rm', '--network=none', '--entrypoint=osv-scanner', SCANNER_IMAGE, '--version']
}

// The scanner's version as a tag (`v2.8.1`) from what `--version` prints, or null. The action
// image is built to say `2.8.1_GHAction` (upstream's .goreleaser.yml), where the release
// binaries say `2.8.1`; both are that release.
export function parseVersion(text) {
  const found = /^osv-scanner version:[ \t]*(\S+)[ \t]*$/m.exec(text ?? '')
  return found ? `v${found[1].replace(/_GHAction$/, '')}` : null
}

// True when `path` is `folder` or anywhere under it.
export function isInside(folder, path) {
  const rel = relative(resolve(folder), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// Decides whether one scan counts. `scannerVersion` is what the image said it is (null if it
// did not say), `exitCode` the scanner's own (null if it never ran or was stopped), `output`
// everything it printed, `resultsText` the results file's text or null.
export function judgeScan({ scannerVersion, exitCode, output = '', resultsText = null, lockfiles = LOCKFILES, root = CONTAINER_WORKSPACE }) {
  const problems = []
  if (scannerVersion !== SCANNER_VERSION) problems.push(PROBLEMS.version(scannerVersion))
  if (exitCode !== 0 && exitCode !== 1) problems.push(PROBLEMS.exit(exitCode))
  if (output.trim() !== '') problems.push(PROBLEMS.logged)

  const read = []
  if (resultsText === null || resultsText.trim() === '') {
    problems.push(PROBLEMS.noResults)
    return { problems, read }
  }
  let results
  try {
    results = JSON.parse(resultsText)?.results
  } catch {
    results = undefined
  }
  if (!Array.isArray(results)) {
    problems.push(PROBLEMS.notJson)
    return { problems, read }
  }
  for (const result of results) {
    const packages = Array.isArray(result?.packages) ? result.packages.length : 0
    read.push({ path: String(result?.source?.path ?? ''), packages })
  }
  for (const lockfile of lockfiles) {
    // The scanner names a source by its path in the container.
    const path = `${root}/${lockfile}`
    if (!read.some((source) => source.path === path && source.packages > 0)) problems.push(PROBLEMS.lockfile(lockfile))
  }
  return { problems, read }
}

export function explain(problem) {
  // No answer is not a wrong answer: a runner that could not pull or start the image says
  // nothing about the pin, and must not send anyone looking for a new digest.
  if (problem === PROBLEMS.version(null)) {
    return 'The version of the scanner image could not be read: the image could not be pulled or started, did not answer in time, or answered in a form this script does not know. Run it again first; nothing here shows the digest is wrong.'
  }
  if (problem.startsWith('version:')) {
    return `The scanner image says it is ${problem.slice(8)}, not ${SCANNER_VERSION}: the digest in scripts/osv-scan.mjs is not that release's.`
  }
  if (problem.startsWith('exit:')) {
    return `The scanner exited with ${problem.slice(5)}. Only 0 (nothing found) and 1 (something found) are a finished scan.`
  }
  if (problem === PROBLEMS.logged) return 'The scanner logged an error (printed above), so its results may be missing findings.'
  if (problem === PROBLEMS.noResults) return 'The scanner wrote no results file.'
  if (problem === PROBLEMS.notJson) return 'The results file is not a scanner report.'
  if (problem.startsWith('lockfile:')) return `The scan did not read ${problem.slice(9)}, so its results are not the whole tree.`
  return problem
}

// The text of the results file, or null unless it is a plain file with something in it.
function readResults(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return null
  return readFileSync(path, 'utf8')
}

function option(argv, name) {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}

function scan(argv, env) {
  const resultsPath = option(argv, '--results')
  const workspace = env.GITHUB_WORKSPACE
  if (!workspace || !resultsPath || !isAbsolute(resultsPath)) {
    console.log('::error::osv-scan: needs GITHUB_WORKSPACE and --results <absolute path>')
    return 2
  }
  if (isInside(workspace, resultsPath)) {
    console.log(`::error::osv-scan: ${resultsPath} is inside the checkout, where the scanned tree could reach it`)
    return 2
  }
  const resultsDir = dirname(resultsPath)
  mkdirSync(resultsDir, { recursive: true })
  rmSync(resultsPath, { force: true })

  // Pulled first, so that what docker prints while pulling is not taken for the scanner's output.
  let scannerVersion = null
  let exitCode = null
  let output = ''
  const pull = spawnSync('docker', ['pull', '--quiet', SCANNER_IMAGE], { stdio: 'inherit' })
  if (pull.status !== 0) {
    output = `docker pull of ${SCANNER_IMAGE} failed${pull.error ? `: ${pull.error.message}` : ''}`
  } else {
    const asked = spawnSync('docker', versionArgs(), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60 * 1000 })
    scannerVersion = parseVersion(asked.stdout)
    const run = spawnSync(
      'docker',
      dockerArgs({ workspace, resultsDir, resultsName: basename(resultsPath), noNetwork: argv.includes('--no-network') }),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 },
    )
    exitCode = run.status
    output = `${run.stdout ?? ''}${run.stderr ?? ''}${run.error ? `\n${run.error.message}` : ''}`
  }

  console.log(`scanner version: ${scannerVersion ?? 'none'} (pinned: ${SCANNER_VERSION})`)
  console.log(`scanner exit code: ${exitCode ?? 'none'}`)
  if (output.trim() !== '') console.log(`scanner output:\n${output.trim().replace(/^/gm, '  ')}`)
  const { problems, read } = judgeScan({ scannerVersion, exitCode, output, resultsText: readResults(resultsPath) })
  console.log(read.length ? 'the scan read:' : 'the scan read nothing')
  for (const source of read) console.log(`  ${source.path} (${source.packages} packages)`)
  for (const problem of problems) console.log(`::error::${explain(problem)}`)
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `problems=${problems.join(' ')}\n`)
  if (problems.length) {
    console.log('This scan does not count: it is not a report on the whole tree.')
    return 1
  }
  return 0
}

// True when the report names the advisory anywhere, as an `id`.
export function namesAdvisory(resultsText, advisory) {
  let found = false
  const walk = (value) => {
    if (found || value === null || typeof value !== 'object') return
    if (!Array.isArray(value) && value.id === advisory) found = true
    for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child)
  }
  try {
    walk(JSON.parse(resultsText ?? ''))
  } catch {
    return false
  }
  return found
}

function sameSet(text, wanted) {
  const got = text.split(' ').filter(Boolean)
  return got.length === wanted.length && wanted.every((item) => got.includes(item))
}

// What the head scan must be refused for in each self-test case that plants a broken scan: for
// exactly this, and for nothing else. A refusal for any other reason would be the case passing by
// accident, and a head scan that wrote nothing would not have exercised what the case is for.
export const PLANTED = {
  // One lockfile is not a lockfile: the scanner writes the other two and exits with an error.
  incomplete: [PROBLEMS.exit(127), PROBLEMS.logged, PROBLEMS.lockfile('mobile/package-lock.json')],
  // The advisory lookup failed: every lockfile and package is listed, with no findings.
  unchecked: [PROBLEMS.exit(127), PROBLEMS.logged],
}

// The verdict of osv-diff.yml. `expect` is `none` for the gate itself; the other values are the
// self-test's, which must see the gate refuse or fail where a pull request must see it pass.
export function judgeGate({ expect, oldOutcome, newOutcome, newProblems = '', reportOutcome, advisory, oldResultsText, newResultsText }) {
  const errors = []
  if (Object.hasOwn(PLANTED, expect)) {
    const wanted = PLANTED[expect]
    if (oldOutcome !== 'success') errors.push('The base scan was refused. Only the head scan was meant to be.')
    if (newOutcome !== 'failure' || !sameSet(newProblems, wanted)) {
      errors.push(`The head scan was not refused for exactly "${wanted.join(' ')}" (it was: ${newOutcome}, "${newProblems}"). The gate would have compared a scan that did not finish.`)
    }
    if (reportOutcome !== 'skipped') errors.push(`The reporter ran on a scan that did not finish (${reportOutcome}).`)
    return { ok: errors.length === 0, errors }
  }
  if (expect !== 'none' && expect !== 'introduced') return { ok: false, errors: [`Unknown expect: ${expect}`] }
  if (oldOutcome !== 'success' || newOutcome !== 'success') {
    errors.push('A scan did not finish, so nothing was compared and this pull request is not cleared. See the scan steps.')
    return { ok: false, errors }
  }
  if (expect === 'none') {
    if (reportOutcome !== 'success') errors.push('This pull request introduces a known vulnerability, or the reporter broke. See the step above.')
    return { ok: errors.length === 0, errors }
  }
  if (reportOutcome !== 'failure') errors.push(`The reporter did not fail on the planted ${advisory}. The gate would have let it through.`)
  if (!namesAdvisory(newResultsText, advisory)) errors.push(`The head scan does not name ${advisory}.`)
  if (namesAdvisory(oldResultsText, advisory)) errors.push(`The base scan names ${advisory}, so the head results reached the base file.`)
  return { ok: errors.length === 0, errors }
}

function judge(env) {
  const input = {
    expect: env.EXPECT,
    oldOutcome: env.OLD_OUTCOME,
    newOutcome: env.NEW_OUTCOME,
    newProblems: env.NEW_PROBLEMS ?? '',
    reportOutcome: env.REPORT_OUTCOME,
    advisory: env.FIXTURE_ADVISORY,
    oldResultsText: readResults(resolve(env.RESULTS_DIR ?? '', 'old-results.json')),
    newResultsText: readResults(resolve(env.RESULTS_DIR ?? '', 'new-results.json')),
  }
  console.log(
    `base scan: ${input.oldOutcome} (${env.OLD_PROBLEMS || 'nothing wrong'}), head scan: ${input.newOutcome} (${input.newProblems || 'nothing wrong'}), reporter: ${input.reportOutcome}, expected: ${input.expect}`,
  )
  const { ok, errors } = judgeGate(input)
  for (const error of errors) console.log(`::error::${error}`)
  return ok ? 0 : 1
}

function main(argv, env) {
  if (argv[0] === 'scan') return scan(argv.slice(1), env)
  if (argv[0] === 'judge') return judge(env)
  console.log('::error::osv-scan: use `scan --results <absolute path> [--no-network]` or `judge`')
  return 2
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process.env)
}
