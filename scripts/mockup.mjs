// Run the dashboard against a scratch Command Center database with demo data, so the UI can be
// viewed without touching command-center/data. Ctrl+C stops both servers.
//
//   npm run mockup                  reuse the scratch database from the last run
//   npm run mockup -- --fresh       rebuild it from scratch
//   npm run mockup -- --port 8790   use another API port
//
// Neither address is one the real dashboard or server uses. A browser keeps edits made offline per
// dashboard address, and sends them to the server they were made against by its address
// (src/command-center/outbox.js). A demo at the real addresses would be handed the owner's waiting
// edits, save them in the scratch database, and have them dropped from the queue.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CC = join(ROOT, 'command-center')
const DATA_DIR = join(tmpdir(), 'polaris-mockup')
const DB_PATH = join(DATA_DIR, 'polaris.db')
export const REAL_PORT = 8788
export const DEMO_PORT = 8798
export const DASHBOARD_PORT = 5183
const DASHBOARD_URL = `http://127.0.0.1:${DASHBOARD_PORT}`

/** The options, or `{ error }` saying what is wrong with them. */
export function parseArgs(argv) {
  const args = { fresh: false, port: DEMO_PORT }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--fresh') args.fresh = true
    else if (argv[i] === '--port') args.port = Number(argv[++i])
    else return { error: `Unknown option: ${argv[i]}\nUsage: npm run mockup -- [--fresh] [--port <number>]` }
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) return { error: '--port needs a number between 1 and 65535' }
  if (args.port === REAL_PORT) return { error: `Port ${REAL_PORT} is the real server's. Edits waiting for it could be sent to the demo, so pick another.` }
  return args
}

/** What the demo's server runs with: its own database and backups, open to its own dashboard. */
export function serverEnv(env) {
  return { ...env, CC_DB: DB_PATH, CC_BACKUP_DIR: join(dirname(DB_PATH), 'backups'), CC_CORS_ORIGINS: DASHBOARD_URL }
}

/** Run one step to completion. A required step that fails ends the script. */
function run(command, commandArgs, { cwd, env, required = true, shell = false }) {
  const result = spawnSync(command, commandArgs, { cwd, env, stdio: 'inherit', shell })
  if (required && result.status !== 0) process.exit(result.status ?? 1)
}

function copyToClipboard(text) {
  for (const [command, ...commandArgs] of [['clip'], ['pbcopy'], ['xclip', '-selection', 'clipboard']]) {
    const result = spawnSync(command, commandArgs, { input: text })
    if (!result.error) return true
  }
  return false
}

// No shell on any platform: the URL carries `&` and `#`, which a shell would split or drop.
function openBrowser(url) {
  const [command, ...commandArgs] =
    process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url]
    : process.platform === 'darwin' ? ['open', url]
    : ['xdg-open', url]
  spawn(command, commandArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

// Starts one of the demo's two servers, its output shown here.
function start(args, options) {
  const child = spawn(process.execPath, args, { ...options, stdio: ['inherit', 'pipe', 'inherit'] })
  child.stdout.on('data', (chunk) => process.stdout.write(chunk))
  return child
}

/** Resolves once `child` prints `text`, and stops reading what it prints. */
function printed(child, text) {
  return new Promise((resolve) => {
    let seen = ''
    const read = (chunk) => {
      seen += chunk
      if (!seen.includes(text)) return
      child.stdout.off('data', read)
      resolve()
    }
    child.stdout.on('data', read)
  })
}

/** Rejects when `child` fails to start or ends, with a code or by a signal. */
function ended(child, what) {
  const end = new Promise((_, reject) => {
    const gone = () => reject(new Error(`${what} did not stay running, so the demo was not opened. Is its port already in use?`))
    child.on('error', gone)
    child.on('exit', gone)
  })
  // It can end long after anything waits for this, and main has its own answer to that.
  end.catch(() => {})
  return end
}

/**
 * Starts the demo's server and then its dashboard, and opens the dashboard with the token in its
 * address. Not before both say they are listening: an address already in use belongs to something
 * else, which would be handed the token. If either does not start, whatever did is stopped.
 */
export async function launch({ port, env, startChild = start, readToken = () => readFileSync(join(DATA_DIR, 'api-token'), 'utf8').trim(), open = openBrowser, copy = copyToClipboard, onExit = (fn) => process.on('exit', fn) }) {
  const children = []
  const stop = () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill()
  }
  onExit(stop)
  try {
    const server = startChild(['src/cli.ts', 'serve', '--port', String(port)], { cwd: CC, env })
    children.push(server)
    const serverEnded = ended(server, `The demo's server (port ${port})`)
    await Promise.race([printed(server, 'listening at'), serverEnded])
    const vite = startChild(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(DASHBOARD_PORT), '--strictPort'], { cwd: ROOT })
    children.push(vite)
    await Promise.race([printed(vite, 'ready in'), ended(vite, `The demo's dashboard (port ${DASHBOARD_PORT})`), serverEnded])
    const serverUrl = `http://127.0.0.1:${port}`
    const token = readToken()
    console.log()
    console.log(`Dashboard:  ${DASHBOARD_URL} (opens already connected)`)
    console.log(`Server URL: ${serverUrl}`)
    if (copy(token)) console.log('API token also copied to the clipboard, in case the Connection page asks for it.')
    console.log('Press Ctrl+C to stop.')
    console.log()
    open(`${DASHBOARD_URL}/#${new URLSearchParams({ 'cc-url': serverUrl, 'cc-token': token })}`)
    return { children, stop }
  } catch (err) {
    stop()
    throw err
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    console.error(args.error)
    process.exit(2)
  }
  // Its own backup folder. The secret store is shared with the real server on purpose, so the
  // mockup shows the real GitHub sign-in (command-center/README.md, GitHub setup). That also means
  // a backup passphrase set from the mockup's Backups card is the real one.
  const env = serverEnv(process.env)

  if (args.fresh) rmSync(DATA_DIR, { recursive: true, force: true })

  for (const folder of [ROOT, CC]) {
    if (!existsSync(join(folder, 'node_modules'))) {
      console.log(`Installing packages in ${folder}`)
      run('npm', ['install'], { cwd: folder, shell: true })
    }
  }

  if (!existsSync(DB_PATH)) {
    mkdirSync(DATA_DIR, { recursive: true })
    console.log('Importing projects and tasks into the scratch database')
    run(process.execPath, ['src/cli.ts', 'import'], { cwd: CC, env })
    console.log('Reading repo checklists from GitHub (skipped on failure)')
    run(process.execPath, ['src/cli.ts', 'sync', 'repo-files'], { cwd: CC, env, required: false })
    run(process.execPath, ['src/dev/seed-demo.ts'], { cwd: CC, env })
  }

  let demo = null
  process.on('SIGINT', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  try {
    demo = await launch({ port: args.port, env })
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  for (const child of demo.children) child.on('exit', (code) => process.exit(code ?? 0))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
