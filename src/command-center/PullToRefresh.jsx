import { RefreshCw } from 'lucide-react'
import { useConnection } from './ConnectionContext'
import { isNativeApp } from './nativeApp'
import { reconnectNow } from './reconnect'
import { PULL_MAX_PX, PULL_THRESHOLD_PX, usePullToRefresh } from './usePullToRefresh'

// The chip that follows a pull (src/index.css, .pull-refresh). Decoration only: it takes no
// pointer and is hidden from assistive technology. The text in the live region is what a screen
// reader hears, and only while a refresh runs.
export function PullIndicator({ state, pull }) {
  const progress = Math.min(1, pull / PULL_THRESHOLD_PX)
  return (
    <>
      <div
        className="pull-refresh"
        data-state={state}
        aria-hidden="true"
        style={{
          '--pull': `${Math.min(pull, PULL_MAX_PX)}px`,
          '--pull-opacity': state === 'idle' ? 0 : Math.max(0.2, progress),
          '--pull-turn': `${Math.round(progress * 270)}deg`,
        }}
      >
        <RefreshCw size={20} aria-hidden="true" />
      </div>
      <span role="status" className="sr-only">{state === 'refreshing' ? 'Refreshing' : ''}</span>
    </>
  )
}

function Puller() {
  const { connected, local, api } = useConnection()
  const view = usePullToRefresh({
    enabled: connected && !local,
    onRefresh: () => reconnectNow(api),
  })
  return <PullIndicator state={view.state} pull={view.pull} />
}

// Pull down at the top of a page to check the server again and reload what is showing. Only in
// the Android app: the WebView has no pull to refresh of its own, and a browser has its own. It
// reads from the server and never writes, so it has no offline op kind and no MCP side.
export default function PullToRefresh() {
  return isNativeApp() ? <Puller /> : null
}
