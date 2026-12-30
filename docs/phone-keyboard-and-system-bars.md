# The phone's system bars and keyboard

How the dashboard keeps clear of Android's status bar, navigation bar, and on-screen keyboard,
in the Android app and in a phone browser, and why. Written 2026-11-10 from research for two
fixes: the drawer's Settings row drawn under the navigation bar (PR #158), and the tab bar riding
on top of the keyboard (src/keyboard.js).

## Edge to edge in the Android app

The app (mobile/) uses Capacitor's SystemBars plugin with `insetsHandling: css` set in mobile/capacitor.config.json, and
index.html sets `viewport-fit=cover`. What the plugin then does depends on the phone's WebView
version (`initWindowInsetsListener` in `@capacitor/android`'s SystemBars.java, Capacitor 9.1):

- **WebView 140 or newer:** the page runs edge to edge, under the status bar and the navigation
  bar, and the WebView fills `env(safe-area-inset-*)` with their sizes. The page has to pad for
  them itself.
- **Older WebView:** the plugin pads the whole window natively by the bars, so the page never
  runs under them and every inset reads 0. Nothing on the page can be covered.

**The icons in the bars.** The dashboard tells the plugin which icons to draw (`setStyle`, from
`applyTheme` in src/theme.js): light ones for a dark surface, dark ones for a light one. Which
surface is behind them depends on the same WebView version:

- **WebView 140 or newer:** the dashboard's own top bar and tab bar are behind them, so the icons
  follow the dashboard's theme, whatever the phone is set to.
- **Older WebView:** the padded strips show the app window's background. The app's Android theme
  is a DayNight one, so that background follows the phone's light or dark setting and takes no
  notice of the theme picked in the dashboard. Until 2026-11-18 the icons followed the theme all
  the same, and the dark theme on a phone set to light drew white icons on a white strip (seen
  on the API 36 emulator's WebView 133). Now the page hands the window the colour of its bars:
  the top bar and the tab bar are both `var(--bg2)`, `barColour` reads that token, and the app's
  own `AppWindow` plugin (AppWindowPlugin.java) paints the window with it. The strips then look
  as they do on a current WebView, and the icons follow the theme there too.

Three things about the older path (`applySystemBars` in src/theme.js, which reads the WebView's
version as the plugin does, through `drawsUnderSystemBars` in src/command-center/nativeApp.js):

- SystemBars puts the theme's background back every time it sets the style, and again on every
  configuration change. So the page sets the style first and the colour after it, and sets both
  again when the phone's setting changes. The plugin also puts its colour back itself after a
  configuration change, once every plugin has been told of it.
- If the colour cannot be read as six hex digits, or the app refuses it, the icons follow the
  phone's setting instead (`systemBarStyle`), so they can be read against the window's own
  background whatever theme is picked.
- The plugin takes an opaque `#rrggbb` and nothing else. A tablet has no tab bar, so on an old
  WebView its bottom strip is the bars' colour over a page of the page's colour.

`statusBarIconsStandOutInBothThemesWhateverThePhoneIsSetTo` in AppEndToEndTest reads the screen in
both themes with the phone set to light and to dark, and once more after the setting is switched
with the app open. On either kind of WebView the strip behind the status bar has to be the colour
of the dashboard's bars and the icons have to stand out from it; the strip behind the gesture bar
is the same window and was looked at in a screenshot, not read by the test. `AppWindowColourTest` holds what the plugin takes
as a colour.

Capacitor also writes `--safe-area-inset-top`, `-right`, `-bottom`, and `-left` on `<html>`, for
WebViews whose `env()` values are wrong. Before WebView 144 the bottom inset is wrong while the
keyboard is up, so the plugin reports 0 for it then. The dashboard reads `env()` through two
tokens in src/index.css, `--safe-top` and `--safe-bottom` (added by PR #158), which are 0 in a
browser.

What pads for the bars:

- The top bar, and what is stuck under it: `--safe-top`.
- The tab bar, the New task button, the sheets, and the drawer: `env(safe-area-inset-bottom)` or
  `--safe-bottom`.

The drawer padded only its top until PR #158, so on a phone with a current WebView its last row,
Settings, sat under the navigation bar. A Samsung phone with three-button navigation shows it
worst, because that bar is about 48px tall against the gesture bar's 24px.

**Testing it.** An emulator's WebView can be older than 140, and then it shows the padded window,
not the edge-to-edge one. The API 36 `medium_phone_api` image behaved that way on 2026-11-10:
the drawer's Settings row showed whole there before the fix. A check that passes
there proves nothing about edge to edge. Read the version first:

```sh
adb shell dumpsys package com.google.android.webview | rg versionName
```

On an image with an older WebView, update "Android System WebView" from the Play Store, or check
on a phone.

## The on-screen keyboard

In the app, the plugin pads the window by the keyboard's height while it is up, so the WebView
gets shorter and everything fixed to its bottom (the tab bar and the New task button) rides up
onto the keyboard. On a 412px-wide phone the tab bar takes 64px of the roughly 400px left above
the keyboard, and none of its buttons are wanted while typing. In a phone browser the keyboard
shrinks the visual viewport instead, and the bar ends up behind the keyboard or over the field,
depending on the browser.

Options looked at:

- **`interactive-widget=resizes-content`** in the viewport meta makes Chrome on Android shrink the
  layout viewport, as the app already does. It decides how the page resizes, not what is shown,
  so on its own it does not move the bar out of the way. Safari does not support it.
- **The VirtualKeyboard API** (`navigator.virtualKeyboard.overlaysContent` and
  `env(keyboard-inset-height)`) lets a page lay the keyboard over itself and place things by its
  height. It is Chromium only, and in the app the window is already shrunk natively, so there is
  nothing for it to overlay.
- **Hide the bar while the keyboard is open.** This is the common pattern: Ionic's tab bar,
  FlutterFlow, and Median all offer it, and native Android apps commonly do it with the IME inset.
  The cost reported for it is flicker when focus moves between fields, which a short delay before
  the bar comes back prevents. The alternative, hiding the bar only on screens that take typing,
  does not fit a dashboard whose views nearly all do.

**What we do.** src/keyboard.js writes `data-keyboard="open"` on `<html>`, and under 640px
src/index.css hides the tab bar and the New task button then, and lets the Add task row being
typed in stop 16px above the keyboard instead of clearing the hidden bar. No browser reports the
keyboard directly, so it counts as open when both of these hold:

- A text field has focus (a text-like `<input>`, a `<textarea>`, or an editable region; not a
  checkbox, a date picker, or a read-only field).
- The visible height has dropped by at least 150px (a phone keyboard is 250px and more; an
  address bar coming and going is about 56px) below what it was with no field focused. The height
  is the visual viewport's times its pinch zoom, so zooming in does not count.

Either test alone gets it wrong. Focus alone would hide the bar for a hardware keyboard, or after
the keyboard is put away with Back while the field keeps focus. A short viewport alone would hide
it in split screen or a small desktop window, which is why the test is a drop from the height
before the field was focused, not a fraction of the screen: a window that is short to begin with
never drops. A first version compared with three quarters of the screen's height and hid the bar
in a short window and on a zoomed page (review of PR #159). The height to measure from is taken
again whenever no field has focus and the bar is showing, and when the window's width changes
(the phone turned), but not on a blur while the bar is hidden, which is usually focus moving to
the next field with the keyboard still up. The bar hides at once, and comes back 200ms after the keyboard closes, so
moving between fields does not flash it. The unit tests are in src/keyboard.test.js, and
`tabBarStepsAsideWhileTheKeyboardIsOpen` in the Android app's AppEndToEndTest checks it with a real
keyboard.

**Everything above the keyboard belongs to what is being typed (2026-12-17).** Hiding the tab bar was
not enough: in the app the WebView is only about 400px tall with the keyboard up, and the top bar
(56px and the status bar's height), the task panel's own sticky header (about 64px) and a sheet that
stopped 56px short of the top left a few lines of room for a field, with a sheet's Create button
scrolled out of sight under the keyboard. So while `data-keyboard="open"` is on `<html>`, and only
under 640px, src/index.css changes these (nothing changes with the keyboard closed, or above 640px):

- **The top bar stops sticking.** It keeps its place in the page and scrolls away with it. On a
  current WebView the page runs under the status bar and the bar's own `--safe-top` padding is what
  backs the status icons, so a fixed strip as tall as `--safe-top` and in the bars' colour
  (`var(--bg2)`, the one `barColour` reads) stays at the top, above every layer, from
  `body::before`. In a browser `--safe-top` is 0 and the strip has no height.
- **The task panel starts at `--safe-top`**, over the top bar, and its header (Mark complete, Close)
  scrolls with the panel instead of sticking. Its scroll padding drops from 72px to 8px, since no
  header is stuck. Esc and the system Back still close it, and the header sticks again when the
  keyboard goes.
- **A sheet may use the full height** under the status bar (`100vh - var(--safe-top)`) and gives back
  a little of its top padding. The New task sheet's Cancel and Create are a foot stuck to the bottom
  of the sheet (`.sheet-foot`, after `.add-due-foot`), at all times, so Create is always in reach; the
  foot carries the sheet's bottom padding and safe area, and the date step keeps its own foot
  instead of using this one.
- **Room kept for the hidden bars is given back.** `html` scroll padding is 16px at the bottom and
  `--safe-top` plus 8px at the top, and the undo toast and the list of failed undos sit 16px above
  the bottom edge instead of 80px, where the tab bar was.
- **Dialogs and the connect screen** take the height there is: the search dialog and `.modal` with
  less padding, the connect form with less above it.

All of it is a CSS rule on the attribute, so no layout is measured and nothing is moved by script.
The one jump to expect is the panel and the sheets growing when the keyboard opens, while the
WebView is scrolling the focused box into view; the look `showFocusedBox` takes once the height has
settled puts a box that ended up cut off back in view. e2e/clipping.spec.js ("nothing is cut off
with the keyboard open") shortens the window the way the app's keyboard does (`openKeyboard` in
e2e/support.js).

**The box being typed in shows whole.** When the keyboard comes up over a focused box, the WebView
scrolls the box to the middle of what is left, and nothing more is needed. That holds when
the text comes after the keyboard, as it does from a finger. If text arrives while the keyboard is
still coming up, the WebView brings only the caret into view: a 44px box is left with its lower
13px under the keyboard, and it stays there. A hardware keyboard with the on-screen one showing as
well can do it, and so can a script, which is how it was found (2026-11-18, the Subtask name box
in a task's panel, WebView 133, in three scripted runs of six). So src/keyboard.js looks once
more: 300ms after the visible height stops changing, a focused box that is cut off at the top or
the bottom is scrolled just far enough to show whole. A box that already shows whole is never
moved, so the WebView's own placing stands in the usual case. It happens only for the keyboard
coming up. A later change of height never scrolls, because in a phone browser the address bar
changes the height while the owner scrolls, and the page must not pull back to the box then. A box
taller than what is visible (long notes) is left to the browser, which keeps the caret in view.
`subtaskBoxShowsWholeWhenTextArrivesWhileTheKeyboardComesUp` in AppEndToEndTest sends keys straight
after the tap, and the three tests that open a box with a real tap now also check it as soon as
the keyboard is up, before anything is typed.

**Putting the keyboard away with a field still focused.** Android's Back closes the keyboard and
leaves the focus, and with the keyboard up the task panel's header does not stick, so a one-line
box such as Notes may be sitting right under the panel's top. When the header sticks again it
would cover that box. So at the moment the attribute is cleared (and only then, for a keyboard that
was marked open, never for an address bar's change of height) src/keyboard.js calls
`scrollIntoView({ block: 'nearest' })` on the focused text field (`keepFocusedBoxClear`). The
scroll padding is the stuck header's height again by then, so a covered box moves just clear of it
and a box already clear stays put. It runs straight after the attribute is cleared, without
waiting for a frame, because scrollIntoView makes the browser apply the new styles first. A field
the owner has scrolled wholly out of sight (Notes still focused while they read later subtasks) is
left where it is, so putting the keyboard away never drags them back up.

A refusal in the New task sheet's foot that is taller than 40vh scrolls inside its own box. With the keyboard open on a short screen the box is lower still, so that the notes field can always show whole between the status bar and the foot. While it
overflows it takes `tabindex="0"` (and an inside focus ring), so a keyboard can reach and scroll to
its last lines even in a browser that does not make scrollers focusable.

## Sources

- [Capacitor SystemBars docs](https://unpkg.com/@capacitor/core@8.5.2/system-bars.md)
- [Capacitor edge-to-edge and safe areas guide (Capawesome)](https://capawesome.io/blog/capacitor-edge-to-edge-and-safe-areas-guide/)
- [Android WebView and insets (Chromium)](https://chromium.googlesource.com/chromium/src/+/da170c2267b2201954efe1c8fa5d2d89ab09f7bf/android_webview/docs/insets.md)
- [The Virtual Keyboard API (Ahmad Shadeed)](https://ishadeed.com/article/virtual-keyboard-api/)
- [interactive-widget and the mobile keyboard](https://loke-dev-lokedevs-projects.vercel.app/blog/stop-using-dvh-interactive-widget-mobile-keyboard)
- [Ionic forum: hide the tab bar when the keyboard is open](https://forum.ionicframework.com/t/how-to-hide-the-tab-bar-when-keyboard-is-open/10723/2)
- [Median: keyboard state tracking](https://docs.median.co/docs/keyboard-state-tracking)
- [Hiding a bottom bar below the keyboard on Android](https://www.codegenes.net/blog/how-to-hide-the-bottomnavigationview-below-keyboard-with-adjustresize-set/)
- [Kotlin Slack: hiding the bottom bar when the keyboard opens](https://slack-chats.kotlinlang.org/t/507890/is-there-any-elegant-way-to-hide-the-bottombar-when-the-keyb)
