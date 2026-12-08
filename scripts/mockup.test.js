import { describe, expect, test } from 'vitest'
import { DASHBOARD_PORT, DEMO_PORT, REAL_PORT, parseArgs, serverEnv } from './mockup.mjs'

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
    expect(env.CC_CORS_ORIGINS).toBe(`http://localhost:${DASHBOARD_PORT}`)
    expect(env.CC_DB).toContain('polaris-mockup')
    expect(env.CC_BACKUP_DIR).toContain('polaris-mockup')
  })

  test('options it does not know are refused', () => {
    expect(parseArgs(['--what']).error).toContain('Unknown option')
    expect(parseArgs(['--port', 'x']).error).toContain('between 1 and 65535')
  })
})
