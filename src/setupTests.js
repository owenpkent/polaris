// Vitest setup (vite.config.js, test.setupFiles): Testing Library's findBy* and waitFor give a
// slow machine five seconds instead of one, for the same reason as the test timeout there.
import { configure } from '@testing-library/react'

configure({ asyncUtilTimeout: 5000 })

// jsdom has window.matchMedia since 31.1.0. With it a completed task waits out its 700ms exit
// animation (completeExitDelay in CompleteBurst.jsx), long enough for its refetch to land in a
// later test. Every suite starts without it, and one that needs it puts in a stub.
delete globalThis.matchMedia
