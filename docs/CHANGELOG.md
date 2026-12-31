# atc Developer Technical Changelog

Detailed code-level history of architectural changes, feature additions/removals, configuration keys, load-balancing engines, protocol hardening, and modified files/functions — ordered chronologically from oldest release to latest release.

---

## [v0.9.5] - 2026-10-28

### Core Multi-Account Proxy Foundation
- **Files Introduced / Updated**:
  - `src/account-manager/strategies/pipelined-strategy.js`, `src/account-manager/index.js`, `src/cli/interactive-dashboard.js`, `src/auth/oauth.js`
- **Capabilities**:
  - Introduced `PipelinedStrategy` proactive quota-step rotation (default `5%` step threshold).
  - Added dual-window quota parsing for 5-hour rolling buckets and 7-day weekly Argon caps.
  - Added subscription tier classification (`[ultra]`, `[pro]`, `[plus]`, `[free]`).
  - Built Alternate Screen Buffer (`\x1b[?1049h`) interactive terminal dashboard and background OAuth refresh handling.

---

## [v1.0.0] - 2026-10-30

### 1. Package Identity & Scope Migration
- **Files Modified**: `package.json`, `bin/cli.js`, `README.md`
- **Functions & Schema Changes**:
  - `package.json`: Renamed `"name"` from `"atc"` to `"@8w6s/atc"`, added `"publishConfig": { "access": "public" }`, and set `"author"` to `"8w6s <satoharuki2321@proton.me>"`.
  - `bin/cli.js`: Updated uninstall guidance from `npm uninstall -g atc` to `npm uninstall -g @8w6s/atc`.

### 2. Removal of Legacy WebUI & Bundle Reduction
- **Files Deleted**:
  - `public/*` (37 HTML/CSS/JS WebUI files).
  - `src/webui/index.js` (1,286 lines of deprecated Express WebUI server endpoints).
- **Files Modified**:
  - `package.json`: Removed `"public"` from `files`, deleted CSS build scripts (`build:css`, `watch:css`, `dev:full`), and removed unused CSS/frontend `devDependencies`.
  - `src/config.js`: Removed `webuiPassword` and legacy WebUI auth config fields.
  - `src/cloudcode/message-handler.js`, `src/cloudcode/streaming-handler.js`: Replaced WebUI remediation prompts with terminal CLI hints (`Run "atc" to inspect and re-authenticate accounts`).

### 3. Live Backend Model Catalog Inspection (`atc models`)
- **Files Modified**: `src/cli/terminal-manager.js`, `bin/cli.js`
- **Functions Added**:
  - `showBackendModels(target, { refresh })` in `src/cli/terminal-manager.js`: Ranks accounts by subscription tier (`ultra > pro > plus > free`), calls Cloud Code `v1internal:fetchAvailableModels`, formats model capabilities (`think`, `vision`, `rec`) alongside 5h-Cap and Weekly quotas, and caches results in `account.quota.models`.

### 4. Flagship Model Flex Binding (`atc flex`) & CLI Lifecycle Suite
- **Files Modified**: `bin/cli.js`, `src/cli/changelog-viewer.js`, `src/cli/interactive-dashboard.js`
- **Functions Added**:
  - `flexCommand()` in `bin/cli.js`: Binds Claude 3.7 Sonnet and Claude 3 Opus aliases to Gemini backends in `~/.config/atc/config.json` and `~/.claude/settings.json`.
  - `daemonCheckCommand()`, `defuseCommand()`, `uninstallCommand()`, and `update` command in `bin/cli.js`.
  - `showInteractiveChangelog()` and `syncUserChangelog()` in `src/cli/changelog-viewer.js`.
  - Fixed `--` / `n/a` quota display fallbacks in `showAccountStatus()` and `runInteractiveDashboard()`, and externalized custom OAuth credentials out of source files into `~/.config/atc/config.json`.

---

## [v1.0.1] - 2026-10-31

### Summary of File Inventory Changes (vs. `v1.0.0`)

- **New Files Added (12)**:
  - `src/utils/upstream-transport.js` — Per-account isolated HTTPS/1.1 socket pools, jittered burst pacer, hourly circuit breaker, gzip/deflate/brotli streaming decoder, idle vs. active stream timeout separation.
  - `src/utils/token-counter.js` — Offline Anthropic-compatible `/v1/messages/count_tokens` heuristic estimator for text, images, documents, tools, thinking blocks, and system prompts.
  - `src/utils/terminal-box.js` — ANSI CSI stripper, East-Asian/Unicode display-column calculator (`getDisplayWidth`, `padEndVisible`, `truncateVisible`), `renderRoundedBox()`, and `renderDoubleBox()`.
  - `src/cli/diagnostics.js` — `runDoctor({ fix })`, `showTelemetryStats()`, `showLiveLogs()`, and `toggleSingleAccountLock()`.
  - `src/cli/tips.js` — Structured `SAFETY_TIPS` knowledge base and `getTipTickerFrame()` constant-cadence ticker engine with configurable scroll speeds (`slow`, `normal`, `fast`, `static`).
  - `src/account-manager/strategies/locked-strategy.js` — `LockedStrategy` (`[safest]`, hard single-account pin).
  - `src/account-manager/strategies/day-split-strategy.js` — `DaySplitStrategy` (`[low-risk]`, max 1 primary + 1 standby per calendar day).
  - `src/account-manager/strategies/shift-split-strategy.js` — `ShiftSplitStrategy` (`[low-risk]`, deterministic AM `00:00–11:59` / PM `12:00–23:59` 2-slot workday split).
  - `src/account-manager/strategies/session-strategy.js` — `SessionStrategy` (`[low-risk]`, natural idle-gap handover after >=45m session work).
  - `src/account-manager/strategies/weekly-guard-strategy.js` — `WeeklyGuardStrategy` (`[low-risk]`, protects 7-day Argon/Opus caps with a 20% weekly reserve floor and 15m minimum stay).
  - `src/account-manager/strategies/warmup-strategy.js` — `WarmupStrategy` (`[moderate]`, 5-request / 45m gentle warm-up drip for newly linked `<48h` accounts while seasoned accounts carry primary load).
  - `src/account-manager/strategies/custom-strategy.js` — `CustomStrategy`, `normalizeCustomProfile()`, `evaluateCustomProfileRisk()`, and `slugifyProfileId()` powering user-authored load balancer profiles (`custom:<id>`).

- **Existing Files Modified (27)**:
  - `package.json`, `bin/cli.js`, `docs/CHANGELOG.md`, `src/index.js`, `src/server.js`, `src/config.js`, `src/constants.js`, `src/changelogs.txt`, `src/auth/oauth.js`, `src/account-manager/index.js`, `src/account-manager/credentials.js`, `src/account-manager/storage.js`, `src/account-manager/strategies/base-strategy.js`, `src/account-manager/strategies/index.js`, `src/account-manager/strategies/pipelined-strategy.js`, `src/cli/accounts.js`, `src/cli/changelog-viewer.js`, `src/cli/interactive-dashboard.js`, `src/cli/terminal-manager.js`, `src/cloudcode/message-handler.js`, `src/cloudcode/streaming-handler.js`, `src/cloudcode/model-api.js`, `src/cloudcode/rate-limit-state.js`, `src/cloudcode/request-builder.js`, `src/modules/usage-stats.js`, `src/utils/helpers.js`, `src/utils/version-detector.js`.

---

### 1. Upstream Transport Isolation & Native Antigravity Client Alignment
- **Files**: `src/utils/upstream-transport.js`, `src/utils/version-detector.js`, `src/cloudcode/request-builder.js`, `src/cloudcode/message-handler.js`, `src/cloudcode/streaming-handler.js`, `src/cloudcode/model-api.js`, `src/auth/oauth.js`, `src/constants.js`
- **Added / Changed**:
  - Replaced shared global `fetch()` socket reuse with `upstreamRequest()` and `upstreamFetch()` in `src/utils/upstream-transport.js`:
    - Dedicated `https.Agent` (`ALPNProtocols: ['http/1.1']`, `maxSockets: 6`, `maxFreeSockets: 2`) keyed per account email (`normalizePoolKey(accountKey)`), preventing two Google accounts from sharing a warm TLS connection.
    - Decoupled idle keep-alive socket expiry (`config.keepAliveIdleSec`, default `30s`) from active streaming socket deadlines (`config.upstreamTimeoutSec`, default `300s`).
    - Added per-account jittered burst pacer (`waitForPacerSlot()` using `config.pacerDelayMs` + `config.pacerJitterPct`) and rolling 1-hour per-account circuit breaker (`checkHourlyAccountBudget()`, `recordAccountRequest()` using `config.hourlyAccountCap`).
  - Updated `src/utils/version-detector.js` (`getClientVersion()`, `generateSmartUserAgent()`) to extract the installed Antigravity version + changelist tuple (`antigravity/<ver> <os>/<arch> google-api-nodejs-client/10.3.0` / `cl=<num>`) with native `2.28.2` fallback.
  - Updated `buildHeaders()` and `buildCloudCodeRequest()` in `src/cloudcode/request-builder.js`:
    - Removed leaked Anthropic SDK / Node Undici headers (`anthropic-beta`, `anthropic-version`, `x-stainless-*`, `sec-fetch-mode`).
    - Removed non-native `request.stream` field from upstream Cloud Code JSON payloads and removed hardcoded synthetic system preambles.
    - Added `scrubClientIdentity()` (controlled by `config.sanitizeClientPrompts`, default `true`) to neutralize third-party CLI identity banners (`Claude Code`, `Cline`, `Roo Code`, `OpenCode`, `Kilo Code`) inside outgoing system instructions without altering user code blocks.
  - Updated `src/auth/oauth.js` and `src/cloudcode/model-api.js` (`loadCodeAssist`, `onboardUser`, `fetchAvailableModels`, `getModelQuotas`) to route control-plane calls through isolated account pools (`accountKey: email`) with synchronized `ClientMetadata` (`ideType: 'ANTIGRAVITY'`, `pluginType: 'GEMINI'`).

### 2. HTTP 403 Classification, Revocation Locking & Rate-Limit Deduplication
- **Files**: `src/account-manager/credentials.js`, `src/account-manager/index.js`, `src/cloudcode/rate-limit-state.js`, `src/cloudcode/message-handler.js`, `src/cloudcode/streaming-handler.js`
- **Added / Changed**:
  - Separated upstream `403` / OAuth error handling into three distinct states:
    1. `[verify-req]` (`VALIDATION_REQUIRED` / `verifyUrl` present): Stores `account.verifyUrl`, optionally pauses automatic routing when `config.pauseOnVerifyReq` is `true` and healthy alternates exist, and highlights `[V] Verify` on the TUI.
    2. `[banned]` (`TOS_VIOLATION`, `ACCOUNT_SUSPENDED`, `SERVICE_DISABLED`): Locks automatic background OAuth token refresh loops in `src/account-manager/credentials.js` (`isPermanentAuthFailure()`) so suspended accounts are never hammered.
    3. `[invalid]` (`invalid_grant` / revoked refresh token): Halts retry loops and marks the account for manual `[R] Re-login`.
  - Added `dedupedMarkRateLimited()` in `src/cloudcode/rate-limit-state.js` so concurrent streams hitting a simultaneous `429` do not compound exponential backoff multipliers.
  - Added global 5-hour quota floor (`config.globalQuotaThreshold`, default `10%`), weekly quota floor (`config.weeklyQuotaThreshold`, default `5%`, `#getWeeklyQuotaFraction()`), and single-account hard lock (`config.singleAccountLock`) inside `AccountManager` (`src/account-manager/index.js`).

### 3. Elimination of the 18-Request TUI Quota Polling Storm
- **Files**: `src/server.js`, `src/cli/interactive-dashboard.js`, `src/cli/terminal-manager.js`, `src/cli/accounts.js`
- **Changed**:
  - Changed `GET /health` in `src/server.js` to return zero-upstream cached pool and capability metadata (`capabilities: ['isolated-tls', 'pacer', 'hourly-cap', 'count-tokens', 'anti-burst-health']`) in `1–3ms`.
  - Added `quotaCacheTtlMs` (`config.quotaRefreshTtlSec`, default `300s`), single-flight `quotaRefreshInFlight` promise deduplication, and sequential `350–700ms` jittered per-account probing on `GET /account-limits?refresh=true` and `atc check`.
  - Added localhost bind enforcement (`config.bindHost` defaults to `'127.0.0.1'`) and port isolation (`43129` fallback when legacy `43128` is occupied).

### 4. Expanded Anti-Ban Load Balancer Modes & Custom Mode Profile Builder
- **Files**: `src/constants.js`, `src/account-manager/strategies/index.js`, `src/account-manager/strategies/base-strategy.js`, `src/account-manager/strategies/pipelined-strategy.js`, `src/account-manager/strategies/locked-strategy.js`, `src/account-manager/strategies/day-split-strategy.js`, `src/account-manager/strategies/shift-split-strategy.js`, `src/account-manager/strategies/session-strategy.js`, `src/account-manager/strategies/weekly-guard-strategy.js`, `src/account-manager/strategies/warmup-strategy.js`, `src/account-manager/strategies/custom-strategy.js`, `src/cli/interactive-dashboard.js`
- **Added**:
  - Expanded built-in `SELECTION_STRATEGIES` from 3 modes to **10 modes**, each annotated with live risk badges (`[safest]`, `[low-risk]`, `[moderate]`, `[elevated]`, `[high-risk]`):
    1. `locked` — Single-Account Lock (`[safest]`)
    2. `day-split` — Daily Primary + Standby (`[low-risk]`)
    3. `shift-split` — Workday 2x12h Shift (`[low-risk]`)
    4. `session` — Idle-Aware Session Shift (`[low-risk]`)
    5. `weekly-guard` — Weekly-Cap Preserver (`[low-risk]`)
    6. `sticky` — Sticky Drain-to-Floor (`[low-risk]`)
    7. `warmup` — Gradual Clone Warm-Up (`[moderate]`)
    8. `pipelined` — Pipelined Quota Shift (`[moderate]`, enforces `minStaySec`)
    9. `hybrid` — Hybrid Smart Score (`[elevated]`)
    10. `round-robin` — Round-Robin (`[high-risk]`)
  - Built `CustomStrategy` (`src/account-manager/strategies/custom-strategy.js`) and interactive `runCustomModeBuilderInline()` (`[N]` create, `[E]` edit, `[D]` delete inside `openLoadBalancerSelector()`), allowing users to configure `baseCore` (`day-slots`, `session-idle`, `sticky-floor`, `quota-step`, `locked`), `maxDailyAccounts`, `requireIdleGap`, `minIdleSec`, `minStaySec`, `quotaStepPct`, `floor5hPct`, `floorWeeklyPct`, `candidateOrder`, and `onUnavailable`, with real-time risk evaluation (`evaluateCustomProfileRisk()`) persisted in `config.customModes`.
  - Updated `src/index.js` `--strategy=<name>` CLI validator via `isValidStrategy()` to accept all 10 built-in modes as well as `custom:<profile-id>`.

### 5. Balanced 4-Tab Engine Settings, High-Contrast Safety Tips Ribbon & 3-Tab Model Mappings
- **Files**: `src/config.js`, `src/cli/interactive-dashboard.js`, `src/cli/tips.js`
- **Added / Changed**:
  - Expanded `~/.config/atc/config.json` schema in `src/config.js` with 14 new persisted operational and UI settings: `singleAccountLock`, `pacerDelayMs`, `pacerJitterPct`, `hourlyAccountCap`, `sanitizeClientPrompts`, `pauseOnVerifyReq`, `keepAliveIdleSec`, `globalQuotaThreshold`, `weeklyQuotaThreshold`, `accountSelection.minStaySec`, `accountSelection.idleBreakSec`, `switchAccountDelayMs`, `upstreamTimeoutSec`, `quotaRefreshTtlSec`, `loginTimeoutSec`, `bindHost`, `showTips`, `tipsDismissScope`, `tipsScrollSpeed`, `maskEmails`, `shimmerTitle`, and `customModes`.
  - Replaced the single-column Settings list with `openEngineSettings()` — a 4-tab, 3-column aligned configuration table (`1. Anti-Ban & Pacing`, `2. Pool & Failover`, `3. UI & Tips Banner`, `4. Network & Daemon`) exposing 27 live parameters with inline range warnings, per-tab defaults reset, and automatic Claude Code + daemon reload sync.
  - Added the scrolling Safety & Operational Tips Ribbon (`src/cli/tips.js` + `interactive-dashboard.js`):
    - High-contrast 256-color badge pills (`getTipBadgeStyle()`) paired with a dark slate ticker strip (`\x1b[38;5;230;48;5;236m`).
    - Locked badge width (`FIXED_TIP_BADGE_WIDTH`) so `viewportCols` never shifts when transitioning between `2/4` and `3/4`, completely eliminating boundary flicker.
    - Added `Ctrl+D` (`openTipDetails()`) full operational guide viewer and `X` hide/show toggle honoring `config.tipsDismissScope` (`'session'` vs. `'permanent'`) and startup `config.showTips`.
  - Redesigned `Model Mappings` (`cur.id === 'model_mapping'` in `src/cli/interactive-dashboard.js`):
    - Fixed the ConPTY overlapping-layer / blank-until-scroll bug by removing the shadowed inner `let isSubScreenActive = false;` declaration, stripping `\x1b[3J` from `c.clearScreen` inside the Alternate Screen Buffer, wiring `activeSubScreenRender` on terminal resize, and keeping TUI sub-screens in raw/nowrap mode without ConPTY line-discipline thrashing.
    - Replaced the cramped unpaginated list and jarring `readline` prompts with a 3-tab aligned table (`1. Claude Code Slots`, `2. Custom Aliases`, `3. Quick Presets`) featuring `[←/→ / Space]` instant backend cycling, 2-step inline cell editing (`[Enter]`), `[N]` inline custom alias creation, `[D]` alias deletion, and bounded viewport pagination.
  - Replaced cryptic `V/R/T/D Acct` footer text with a 2-line context-aware shortcut bar, added `[Space]` `Manage Account` popup (`openAccountActionsMenu()`), and matched `  > ` / `  · ` cursor widths (4 columns) across every screen.

### 6. CLI Observability, Chronological English Changelogs, Border Alignment & Windows Storage Fix
- **Files**: `bin/cli.js`, `src/cli/diagnostics.js`, `src/modules/usage-stats.js`, `src/server.js`, `src/cli/changelog-viewer.js`, `src/changelogs.txt`, `src/utils/terminal-box.js`, `src/index.js`, `src/account-manager/storage.js`
- **Added / Fixed**:
  - Added `atc doctor [--fix]`, `atc stats`, `atc logs [-f]`, `atc lock [on|off]`, and `POST /v1/messages/count_tokens`.
  - Recorded rolling request, input/output token, error code (`429`, `403`, `5xx`), and recent request ring-buffer telemetry in `src/modules/usage-stats.js` (`GET /api/stats`).
  - Rewrote `src/changelogs.txt` and `~/.config/atc/CHANGELOG.md` in 100% English and updated `parseChangelogFile()` / `showInteractiveChangelog()` in `src/cli/changelog-viewer.js` to sort and navigate chronologically from **oldest release (`v0.9.5`) to newest release (`v1.0.1 Latest`)**, adding `[SECURITY]` badge formatting, clean word wrapping, vertical `[↑/↓]` scrolling, and `[L]` Latest / `[F]` Oldest jump keys.
  - Audited and fixed all right-hand box borders (`│` and `║`) across `src/cli/changelog-viewer.js`, `src/cli/interactive-dashboard.js`, `bin/cli.js`, and `src/index.js` via `src/utils/terminal-box.js` (`getDisplayWidth()`, `renderRoundedBox()`, `renderDoubleBox()`).
  - Hardened `saveAccounts()` in `src/account-manager/storage.js` with per-process unique temp filenames (`${configPath}.${process.pid}.${++tmpCounter}.tmp`) and Windows `EPERM`/`EACCES`/`EBUSY` rename retries + safe in-place write fallback to prevent HTTP 500 errors during concurrent TUI and daemon saves.

### 7. Claude Desktop App Native Integration
- **Files Modified / Added**: `src/utils/claude-config.js`, `bin/cli.js`, `README.md`
- **Capabilities**:
  - Automatically resolves OS-specific Claude Desktop config paths:
    - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
    - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
    - Linux: `~/.config/Claude/claude_desktop_config.json`
  - Registers the local `atc` MCP bridge server with `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` configuration.
  - Generates cross-platform launcher scripts (`~/.config/atc/launch-claude-desktop.cmd` on Windows, `.sh` on macOS/Linux) that set `ANTHROPIC_BASE_URL` before launching Claude Desktop.
  - Added CLI lifecycle commands: `atc desktop setup`, `atc desktop status`, and `atc desktop launch`.

### 8. Outbound Proxy IP Pool & IP Correlation Defense
- **Files Introduced / Modified**: `src/utils/proxy-pool.js`, `src/utils/upstream-transport.js`, `src/config.js`, `docs/GOOGLE_BAN_MECHANISMS.md`
- **Capabilities**:
  - Introduced `ProxyPoolManager` supporting HTTP CONNECT tunneling with TLS upgrade, maintaining Go-style client wire fingerprints and ALPN negotiation over external proxies.
  - 3 proxy rotation strategies:
    - `sticky-account` (Default & Recommended): SHA-256 hashes account IDs to pin each Google account to a dedicated proxy IP, eliminating multi-IP hopping that triggers Google security verification.
    - `round-robin`: Cycles through healthy proxies sequentially for distributed subagent bursts.
    - `random`: Uniformly selects among active forward proxies.
  - Health monitoring: Tracks consecutive failure counts, enforces 60-second cooldowns for dead proxies, and gracefully falls back to direct connection if all proxies time out (`proxyFallbackDirect`).

### 9. Settings & Model Mappings TUI Overhaul
- **Files Modified**: `src/cli/interactive-dashboard.js`
- **Improvements**:
  - Redesigned Engine Settings into 5 balanced categories: `Anti-Ban & Pacing`, `Pool & Failover`, `Proxy IP Pool`, `Claude & Desktop`, and `UI & Tips Banner`.
  - Replaced numeric hotkeys (`1-4`) with smooth arrow-key tab navigation (`[←/→]`, `h/l`, `Tab`).
  - Streamlined controls: `[Enter]` and `[Space]` strictly toggle boolean settings and cycle preset values; `[E]` triggers inline value editing.
  - Removed duplicate action entries (`Save All Settings & Return to Dashboard`).
  - Fixed Model Mappings ConPTY layer overlap by executing synchronous alternate screen and scrollback buffer flushes (`\x1b[2J\x1b[3J\x1b[H`).
  - Aligned table columns and header boxes using Unicode box-drawing characters (`│`, `·`) instead of misaligned ASCII pipes (`|`).

### 10. Critical Safety & Protocol Hardening (Claude Review Remediation)
- **Files Modified**: `src/cloudcode/streaming-handler.js`, `src/cloudcode/sse-streamer.js`, `src/account-manager/storage.js`
- **Hardening**:
  - Guarded mid-stream retries in `streaming-handler.js`: Prevents re-emitting duplicate `message_start` events when connections drop after the initial chunk, allowing `server.js` to emit a proper SSE error event.
  - Fixed trailing SSE buffer drainage in `sse-streamer.js` when upstream chunks terminate without trailing newlines.
  - Mapped upstream Cloud Code finish reasons (`SAFETY`, `BLOCKLIST`, `MALFORMED_FUNCTION_CALL`) to official Anthropic `refusal` and `stop_sequence` reasons instead of synthetic `end_turn`.
  - Protected account token storage: Preserves corrupted JSON configurations as `.corrupt-<timestamp>` backups, automatically falls back to `accounts.json.bak`, and sets `0600` POSIX file permissions.

### 11. Automated Native Test Suite
- **Files Introduced**: `tests/proxy-pool.test.js`, `tests/claude-config.test.js`, `tests/sse-streamer.test.js`, `tests/terminal-box.test.js`
- **Capabilities**:
  - Integrated Node.js built-in test runner (`node --test tests/*.test.js`) in `package.json` with 14 automated unit tests covering proxy pooling, SSE mapping, ANSI box rendering, and Claude Desktop path discovery.

---

## [v1.0.2] - 2026-12-31 (Latest)

- **[FIX]** Grounding source URLs are resolved from vertexaisearch redirects to the real article URLs in streaming search results.
- **[FIX]** Obscura search queries Bing (DuckDuckGo HTML blocks headless fetches) and logs result counts for diagnosis.
- **[FIX]** Obscura install falls back to downloading the official Windows release zip directly when Scoop is unavailable, and adds it to the user PATH.
- **[FIX]** Obscura install from Settings shows step progress (download/install, verify, ready) instead of a silent wait.
- **[FIX]** Streaming responses now emit `web_search_tool_result` blocks from grounding metadata, so clients show real sources instead of "No results".
- **[FEAT]** Picking the obscura search backend checks whether Obscura is installed; if not, a dedicated screen offers Install or Cancel (cancel keeps Google grounding).
- **[FEAT]** Web Search Backend setting: choose Google grounding or native Obscura search (ATC runs the local Obscura headless browser and injects raw sources), or off.
- **[FEAT]** Native web search: Anthropic's `web_search` server tool is mapped to Google Search grounding, and grounding results return as `web_search_tool_result` blocks, so Claude Code search works through ATC.
- **[FIX]** Audit critical wave: control endpoints no longer trust forwarded (reverse-proxy) requests as loopback, malformed model/messages types return 400 instead of killing the daemon, API-key comparison is byte-safe, and short-429 retries are capped.
- **[FIX]** `atc quota` prints exactly one line per account so accounts never run together.
- **[FIX]** `/account-limits` response now actually includes `quotaSummary` (it was dropped when building the response), and `atc quota` reads per-model quota from `limits`.
- **[FIX]** `atc quota` falls back to per-model quota numbers when window buckets are not reported, and quota-summary probing also tries the sandbox endpoint.
- **[FEAT]** `atc quota` prints the real quota windows as text, and `atc init` offers to install an `/atc-quota` skill so the agent relays ATC's own numbers verbatim instead of estimating.
- **[FEAT]** Quota windows are reported to Claude Code/Desktop via `anthropic-ratelimit-unified-5h/7d-*` response headers on `/v1/messages`, so the client's usage display reflects Google quota.
- **[FEAT]** Dashboard 5h-Cap/Weekly columns now use the real `retrieveUserQuotaSummary` window buckets when available, falling back to per-model quota.
- **[FEAT]** Real 5-hour/weekly quota windows via `retrieveUserQuotaSummary`, cached per account and exposed as `quotaSummary` in `/account-limits` alongside per-model quota.
- **[FEAT]** VPS/expose mode: binding beyond loopback refuses to start without a strong API key, key comparison is timing-safe, control endpoints stay loopback-only, and `docs/VPS.md` covers systemd + Caddy TLS deployment.
- **[FIX]** Dashboard Action/Details text block is separated from the account table by a blank line at the very bottom.
- **[FEAT]** Engine Settings gains Cloak Mode, Thinking Budget Cap and Dashboard Auto-Reload interval, all wired to real config (`cloakMode`, `thinkingBudgetCap`, `dashboardAutoReloadSec`).
- **[FIX]** Audit wave 2: home directory resolution uses `os.homedir()` everywhere (Git Bash HOME no longer splits CLI and daemon config on Windows); `/v1/models` drops Claude 3-era IDs and lists the current Opus/Sonnet 5.5 tiers.
- **[FIX]** Pre-publish audit wave: dashboard presets and editor defaults no longer write mappings to models that left the catalog; Claude thinking respects `thinking.type` and `output_config.effort` instead of a blanket 32000 budget; quota fallbacks anchor on a live model; README/PROJECT-SETUP no longer teach the obsolete own-project/OAuth-client flow.
- **[FIX]** Model picker arrow keys work: the picker key handler had landed in a different sub-screen's key handler, so ↑/↓ moved the hidden mappings cursor instead of the picker.
- **[FIX]** Model picker paging also works with Tab / Shift+Tab and Ctrl+D / Ctrl+U for keyboards without PgUp/PgDn.
- **[FEAT]** Dashboard auto-reloads every 10 seconds (accounts, quota, proxy health) without needing Ctrl+R; skipped while a sub-screen is open.
- **[FEAT]** Enter on a Model Mappings slot or alias opens a dedicated model picker listing the selected account's catalog, with type-to-filter, paging and the current model marked, instead of blindly cycling to the next backend.
- **[FIX]** Model Mappings backend cycling now walks the selected account's own model catalog (sorted by family and name) instead of a hardcoded list mixed with every account's models; slot defaults point at current catalog models.
- **[FIX]** `atc models` sorts the catalog by family (Claude, Gemini, then the rest) and natural name order instead of Google's arbitrary return order.
- **[FIX]** Dashboard Model Mappings no longer crashes with `RangeError: Maximum call stack size exceeded`: `getMappingTarget` recursed into the canonical tier key, which contains the same tier word, so an absent mapping looped forever. One alias hop, then the catalog default.
- **[FEAT]** Claude Code tier mapping now lives in `~/.claude/settings.json`: init/reinit/start write `ANTHROPIC_DEFAULT_OPUS_MODEL` / `SONNET` / `HAIKU` pointing at real catalog models (only when absent, so a user's own mapping wins), uninstall removes ATC's values, and `atc flex` writes the correct variable names instead of the old `ANTHROPIC_DEFAULT_SONNET`-style keys Claude Code ignores.
- **[FIX]** Default Opus/Sonnet mapping targets a model still in the catalog (`claude-opus-5-5-high` / `claude-sonnet-5-5-high`); the old `gemini-3.8-flash-high` default left the catalog, so Claude Code prompts 404'd on daily and 429'd on prod and retried for a minute. `atc flex` writes the same current targets.
- **[FIX]** `atc login` exits after linking an account instead of hanging: the ESC/Q key listener left stdin in raw mode and resumed, keeping the event loop alive.
- **[FIX]** Login uses Antigravity's public installed-app OAuth client by default again, like antigravity-claude-proxy. A user-owned OAuth client cannot work: Google bills its tokens to the client's own project, which has no cloudcode-pa entitlement, so every request failed with 403 SERVICE_DISABLED naming the user's project. `atc init`/`login`/`start` no longer require creating a Google Cloud project or OAuth client, the config `oauth` block is ignored, and `/v1/messages` no longer 503s without a configured project. Existing accounts must log in again so their tokens are minted by the default client.
- **[FIX]** A stored managed project equal to the init project is now treated as poisoned state and ignored, and discovery no longer passes the init project as `metadata.duetProject` (Google echoed it back as the companion project, so requests kept dying with SERVICE_DISABLED even after the precedence fix). Discovery rejects that companion project and onboards for a real managed project instead.
- **[FIX]** Requests no longer bill to the project entered in `atc init`: Google never provisions a user-owned project for the private Cloud Code API, so forcing it made every request fail with 403 SERVICE_DISABLED naming the user's own project. Each account's Google-managed project (loadCodeAssist/onboarding) wins again, matching antigravity-claude-proxy; the init project hosts the OAuth client and is linked as `metadata.duetProject` during discovery.
### Cloud Code Compatibility Restoration (PR #1)
- **Files Added**: `src/format/client-identity.js`, `tests/cloudcode-compat.test.js`
- **Files Modified**: `src/cloudcode/request-builder.js`, `src/format/content-converter.js`, `src/format/request-converter.js`, `src/format/schema-sanitizer.js`, `src/utils/version-detector.js`, `src/constants.js`, `src/config.js`
- Caller system prompt moves from `systemInstruction` (opaque 429 RESOURCE_EXHAUSTED from cloudcode-pa) into the first user turn; `systemInstruction` carries only the Antigravity identity, with `cloakMode` / `ANTIGRAVITY_CLOAK_MODE` (strip/neutral/none/legacy). Claude Code / Anthropic identity strings are scrubbed whole-word.
- `functionResponse.name` carries the real tool name; failed tool results keep `is_error` semantics for Gemini via the `error` key.
- Tool schema cleaning is a single linear pass with a 128-level nesting guard.
- `loadCodeAssist` tries prod before daily; fallback Antigravity User-Agent is 2.32.0.

### False-Positive [banned] Fix (PR #2)
- **Files Modified**: `src/cloudcode/rate-limit-state.js`, `src/cloudcode/message-handler.js`, `src/cloudcode/streaming-handler.js`, `src/cloudcode/model-api.js`, `src/account-manager/credentials.js`, `src/server.js`, `src/cli/terminal-manager.js`, `src/cli/interactive-dashboard.js`, `bin/cli.js`
- Ban classification is narrow: only Google's ToS-disabled pairing ("has been disabled" + "violation of terms of service") marks [banned] and locks refresh; loose 403 markers (`service_disabled`, `terms_of_service`, `policy_violation`) no longer permanently lock healthy accounts.
- Generic 403s fall through to the next endpoint instead of marking the account invalid and halting rotation; `isValidationRequired` no longer treats PERMISSION_DENIED/ACCESS_DENIED as a validation checkpoint.
- New `atc unban <id|email>` command clears a saved ban/invalid mark for re-probing.
- Verified live 2026-12-31: two accounts previously stuck [banned] with plan [unknown] authenticated OK after unban + check on the fixed build. Test suite: 27/27.
