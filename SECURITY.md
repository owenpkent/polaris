# Security

## Supported versions

The newest signed release (a `vX.Y.Z` tag) and `main` are supported. Fixes land on `main` first and ship in the next release. There are no maintained release branches, so an older release gets a fix by updating to the newest one (`cc update --release`).

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub's private vulnerability reporting on this repository: open the Security tab at https://github.com/owenpkent/polaris/security and choose Report a vulnerability, or go straight to https://github.com/owenpkent/polaris/security/advisories/new. There is no public email address for reports yet.

Include what you found, how to reproduce it, which commit you tested, and what you think the impact is. A proof of concept helps. If the problem is in a dependency, say which one and whether it has its own advisory.

## What to expect

- An acknowledgement within seven days.
- A fix on `main`, with a note in the commit message that it closes a reported issue, once the fix is ready. Reports that need a design change take longer, and you will hear where things stand.
- Credit in the advisory and the commit if you want it. Say so in the report, and say how you want to be named.
- The advisory is published after the fix lands.

## Security model, in short

This is how Polaris is meant to be deployed. A report that shows one of these promises being broken is in scope. A report that assumes a different deployment (the daemon on a public address, a shared machine with a writable data folder) is still welcome, but it may be answered with documentation rather than a code change.

- **Loopback only.** The HTTP server binds to 127.0.0.1 and warns if asked to bind anywhere else. Every response forbids framing. Remote access is the owner's choice, over a private network they control; there is no OAuth, so the server is not meant to face the public internet.
- **Bearer tokens, one per trust boundary.** Three independent tokens are generated next to the database: `api-token` for the dashboard's REST API, `mcp-token` for the full MCP endpoint, and `mcp-readonly-token` for the read-only MCP endpoint. Each is compared in constant time. The tokens live in files next to the database; `CC_API_TOKEN`, `CC_MCP_TOKEN`, and `CC_MCP_READONLY_TOKEN` can set them instead, for scripted setups; a value set this way must be at least 32 characters, and the server refuses to start with a shorter one. An MCP token is refused by the REST API, so an agent cannot reach the route that enables rules. The two GitHub sign-in callbacks accept only a single-use state value that expires after ten minutes, and `GET /api/identity` answers a challenge with an HMAC keyed by the api token without revealing it. The dashboard's static files are served without a token and hold no data, and the GitHub webhook route, which exists only when a webhook secret is configured, checks each delivery's HMAC signature instead.
- **Tailscale identity is opt-in, REST-only, and loopback-only.** With `CC_TAILSCALE_LOGIN` set, a request on `/api/*` is the owner when it arrives from loopback (where `tailscale serve` on the same machine connects from) carrying that login in `Tailscale-User-Login`, which the proxy sets itself and strips from the client. It is an alternative to the api token, never to an MCP token: `/mcp` and `/mcp/readonly` ignore the header. Unset, the default, the header is ignored everywhere. What it trusts is written in docs/tailscale-identity.md: a process on the host can send the header itself, and every process on one of the owner's tailnet devices is the owner on `/api`. A write over identity must also come from the dashboard's own origin (`Sec-Fetch-Site: same-origin`, or an `Origin` naming the server's own host) or from an origin the owner listed in `CC_CORS_ORIGINS` (the Android app at `https://localhost`; the built-in development default never counts), because the header proves the device and not the page: without it, any website open in the owner's browser could send a simple cross-site POST through the proxy as the owner.
- **Read-only GitHub App.** The only GitHub credential is the user token of a GitHub App with read-only permissions (metadata, contents, issues, pull requests, checks, statuses) and webhooks off. Nothing in Polaris writes to GitHub or to any repository. Personal access tokens and the `gh` login are not used.
- **One secret store.** The GitHub App's client secret and sign-in, and the backup passphrase if one is set, live in a secret store: Windows DPAPI on Windows, a `secrets.json` with mode 0600 elsewhere, which the server refuses if group or others can read it. Secrets are never in the database, in git, or in a log, and the GitHub sign-in and the backup passphrase are never read from an environment variable. The optional webhook receiver takes its HMAC secret from `GITHUB_WEBHOOK_SECRET`. The backup passphrase can be set over the REST API and is never returned by any route, and there is no MCP tool that touches it.
- **Untrusted text is marked and never followed.** A task whose title or notes came from a third party carries an `untrusted_text` flag that is set at ingest, inherited by anything derived from it, and never cleared. Such a task always starts in the inbox; the store refuses any other starting status. MCP output labels the text `UNTRUSTED-TEXT`, the server instructions tell the agent to treat it as data, no model reads it on the server, and rules cannot copy it into trusted fields.
- **Agents propose.** Rules created over MCP are saved disabled and cannot be enabled, edited, or deleted over MCP. Rule actions cannot complete, drop, accept, or reject a task, or reach outside the database. Offline edits replayed from the dashboard can only create, edit, complete, reopen, move, or comment on a task, never touch the inbox, a rule, a goal, or a project.
- **The Android app adds no new boundary.** It is the dashboard in a WebView and stores the server URL and api token in the WebView's localStorage, as a browser does. A share into the app is the owner's own action and never creates an inbox item. Due-date reminders are local notifications scheduled on the phone; nothing is sent to a push service. See [mobile/README.md](mobile/README.md).
- **Updates are owner-run and signed.** The daemon never runs an update. `cc update`, or the OS-scheduled `cc update --auto`, installs only a `vX.Y.Z` tag that carries exactly one signature, SSH or X.509 (the EV certificate on the release token), from a key in the pinned `data/release-signers`, which only `cc update --trust-signers` changes. An SSH signature is checked with `git verify-tag` against that file alone, an X.509 one by the updater's own verifier against the RSA keys in it, with no certificate chain or trust store, and an OpenPGP signature is refused. `--auto` installs only releases newer than the running one, never `main`. The release check is a credential-free `git fetch --tags`. While the database snapshot a rollback restores is taken, a write barrier refuses every write.
- **Bounded engines.** Rule patterns run on a linear-time matcher that refuses backreferences and lookaround, and recurrence rules are walked over a bounded horizon, so no stored rule can stall the daemon.
- **Audit log.** Every change is an event with an actor (human, agent, system, rule). `npm run cc -- show <id>` prints a task's history.

These promises are stated as tests in `command-center/src/invariants.test.ts`. A security fix that needs one of those tests to change is a design change, and the report will say so.

A security review of the codebase in September 2026 found seven issues, all of which have been fixed. The review itself is not published.
