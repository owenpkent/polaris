import { useRef, useState } from 'react'
import { Menu as MenuIcon, MessageSquare, Monitor, Moon, PanelLeftClose, PanelLeftOpen, Search, Sun } from 'lucide-react'
import { Menu } from './command-center/Menu'
import UpdateButton from './UpdateButton'

// The theme control is a menu rather than a two-state toggle so "System" stays
// reachable: a toggle can only ever leave the choice pinned to one theme.
const THEME_LABELS = [
  ['system', 'System', Monitor],
  ['light', 'Light', Sun],
  ['dark', 'Dark', Moon],
]

export default function TopBar({
  title,
  onMenuClick,
  menuOpen,
  sidebarHidden = false,
  sidebarId = 'app-sidebar',
  onSidebarToggle,
  sidebarToggleRef,
  menuButtonRef,
  onChatClick,
  chatOpen,
  chatButtonRef,
  onSearchClick,
  searchOpen = false,
  searchButtonRef,
  theme = 'system',
  resolvedTheme = 'dark',
  onThemeChange,
}) {
  const themeButtonRef = useRef(null)
  const [themeMenuOpen, setThemeMenuOpen] = useState(false)
  // The icon shows what is on screen now, not which choice is stored, so
  // "System" still reads as light or dark at a glance.
  const ThemeIcon = resolvedTheme === 'light' ? Sun : Moon

  const themeItems = THEME_LABELS.map(([id, label, Icon]) => ({
    key: id,
    label,
    icon: <Icon size={16} aria-hidden="true" />,
    checked: theme === id,
    radio: true, // one choice, not three independent toggles
    onSelect: () => onThemeChange?.(id),
  }))

  return (
    <header
      className="topbar"
      style={{
        background: 'var(--bg2)',
        borderBottom: '1px solid var(--bd-surface)',
        boxShadow: 'var(--shadow-bar)',
        // position, top, and z-index are in .topbar (src/index.css), which lets the keyboard-open
        // rule there stop the bar sticking.
        display: 'flex',
        alignItems: 'center',
      }}
    >
      <button
        ref={menuButtonRef}
        type="button"
        aria-label="Open navigation"
        aria-expanded={menuOpen}
        onClick={onMenuClick}
        className="icon-btn topbar-menu-btn"
        style={{ color: 'var(--t1)' }}
      >
        <MenuIcon size={22} aria-hidden="true" />
      </button>
      {onSidebarToggle && (
        // Desktop only (.topbar-sidebar-btn): the phone has the menu button and the tab bar.
        <button
          ref={sidebarToggleRef}
          type="button"
          aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'}
          aria-expanded={!sidebarHidden}
          aria-controls={sidebarId}
          title={`${sidebarHidden ? 'Show' : 'Hide'} sidebar (Ctrl+\\)`}
          onClick={onSidebarToggle}
          className="icon-btn topbar-sidebar-btn"
          style={{ color: 'var(--t1)' }}
        >
          {sidebarHidden ? <PanelLeftOpen size={22} aria-hidden="true" /> : <PanelLeftClose size={22} aria-hidden="true" />}
        </button>
      )}
      <h1
        style={{
          fontSize: '1.25rem',
          fontWeight: 600,
          color: 'var(--t1)',
          margin: 0,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {title}
      </h1>
      <div className="topbar-actions">
        {/* Only while the server names a newer signed release, or once after one went in (src/UpdateButton.jsx). */}
        <UpdateButton />
        {onSearchClick && (
          <button
            ref={searchButtonRef}
            type="button"
            aria-label="Search tasks"
            aria-haspopup="dialog"
            aria-expanded={searchOpen}
            title="Search tasks (/)"
            onClick={onSearchClick}
            className="icon-btn"
            style={{ color: 'var(--t1)' }}
          >
            <Search size={20} aria-hidden="true" />
          </button>
        )}
        <button
          ref={themeButtonRef}
          type="button"
          aria-label="Theme"
          aria-haspopup="menu"
          aria-expanded={themeMenuOpen}
          onClick={() => setThemeMenuOpen((open) => !open)}
          className="icon-btn"
          style={{ color: 'var(--t1)' }}
        >
          <ThemeIcon size={20} aria-hidden="true" />
        </button>
        <Menu
          anchorRef={themeButtonRef}
          open={themeMenuOpen}
          onClose={() => setThemeMenuOpen(false)}
          items={themeItems}
          align="end"
          minWidth={180}
          label="Theme"
        />
        {onChatClick && (
          <button
            ref={chatButtonRef}
            type="button"
            aria-label="Ask Polaris"
            aria-expanded={chatOpen}
            onClick={onChatClick}
            className="icon-btn"
            style={{ color: 'var(--t1)' }}
          >
            <MessageSquare size={22} aria-hidden="true" />
          </button>
        )}
      </div>
    </header>
  )
}
