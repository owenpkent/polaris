import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { DASHBOARD_PORT, DEMO_PORT, REAL_PORT, launch, parseArgs, serverEnv } from './mockup.mjs'

// Edits made offline are kept per dashboard address and sent by server address, so a demo that
// shares either with the real dashboard could take the owner's waiting edits into its scratch
// database, and the real server would never get them.
describe('npm run mockup keeps apart from the real dashboard', () => {
  test('its dashboard is at an address the real one is never at', () => {
    // 5173 is npm run dev; 8788 is the daemon, which serves the built dashboard.
    expect([5173, REAL_PORT, DEMO_PORT]).not.toContain(DASHBOARD_PORT)
  })

  test('its server is never on the real port, by default or by asking', () => {
    expect(parseArgs([])).toEqual({ fresh: false, port: DEMO_PORT })
    expect(DEMO_PORT).not.toBe(REAL_PORT)
    expect(parseArgs(['--port', String(REAL_PORT)]).error).toContain('real server')
    expect(parseArgs(['--fresh', '--port', '8790'])).toEqual({ fresh: true, port: 8790 })
  })

  test('its server answers its own dashboard alone, on its own database', () => {
    const env = serverEnv({ CC_DB: 'real.db', CC_CORS_ORIGINS: 'http://localhost:5173' })
    expect(env.CC_CORS_ORIGINS).toBe(`http://127.0.0.1:${DASHBOARD_PORT}`)
    expect(env.CC_DB).toContain('polaris-mockup')
    expect(env.CC_BACKUP_DIR).toContain('polaris-mockup')
  })

  test('options it does not know are refused', () => {
    expect(parseArgs(['--what']).error).toContain('Unknown option')
    expect(parseArgs(['--port', 'x']).error).toContain('between 1 and 65535')
  })
})

// The dashboard is opened with the demo's token in its address, so it is opened only once the
// demo's own servers hold their ports: anything else there would be handed the token.
describe('starting the demo', () => {
  let children
  let open
  let copy

  // Plays a server: `says` is what it prints, and without it the server ends at once, as one does
  // whose port is taken.
  function fakeChild(says) {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.exitCode = null
    child.signalCode = null
    child.kill = vi.fn()
    queueMicrotask(() => {
      if (says) child.stdout.emit('data', Buffer.from(says))
      else {
        child.exitCode = 1
        child.emit('exit', 1)
      }
    })
    return child
  }
  const run = (...says) => {
    children = []
    const next = [...says]
    return launch({
      port: DEMO_PORT,
      env: {},
      startChild: () => { children.push(fakeChild(next.shift())); return children[children.length - 1] },
      readToken: () => 'scratch',
      open,
      copy,
      onExit: () => {},
    })
  }

  beforeEach(() => {
    open = vi.fn()
    copy = vi.fn()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  test('opens the dashboard once both servers are listening', async () => {
    await run('HTTP server listening at http://127.0.0.1', 'VITE ready in 200 ms')
    expect(open).toHaveBeenCalledTimes(1)
    const url = new URL(open.mock.calls[0][0])
    expect(url.port).toBe(String(DASHBOARD_PORT))
    expect(new URLSearchParams(url.hash.slice(1)).get('cc-token')).toBe('scratch')
  })

  test('a dashboard port in use: nothing is opened or copied, and the server is stopped', async () => {
    await expect(run('HTTP server listening at http://127.0.0.1', null)).rejects.toThrow(String(DASHBOARD_PORT))
    expect(open).not.toHaveBeenCalled()
    expect(copy).not.toHaveBeenCalled()
    expect(children[0].kill).toHaveBeenCalled()
  })

  test('a server that is killed while the dashboard starts: nothing is opened, and the dashboard is stopped', async () => {
    const started = run('HTTP server listening at http://127.0.0.1', 'VITE starting')
    await vi.waitFor(() => expect(children).toHaveLength(2))
    // A signal leaves no exit code.
    children[0].signalCode = 'SIGKILL'
    children[0].emit('exit', null, 'SIGKILL')
    await expect(started).rejects.toThrow(String(DEMO_PORT))
    expect(open).not.toHaveBeenCalled()
    expect(children[0].kill).not.toHaveBeenCalled()
    expect(children[1].kill).toHaveBeenCalled()
  })

  test('once it is open, nothing goes on collecting what the servers print', async () => {
    await run('HTTP server listening at http://127.0.0.1', 'VITE ready in 200 ms')
    expect(children.map((child) => child.stdout.listenerCount('data'))).toEqual([0, 0])
  })

  test('a server port in use: the dashboard is not started', async () => {
    await expect(run(null)).rejects.toThrow(String(DEMO_PORT))
    expect(children).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  })
})
