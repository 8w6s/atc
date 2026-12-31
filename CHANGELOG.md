# atc Changelog (Oldest to Latest)

All notable changes to the atc proxy and multi-account manager, ordered chronologically from oldest release to latest release.

## [v0.9.5]

- **[NEW]** Introduced Pipelined Quota Shift load balancing to rotate accounts proactively after configurable quota steps.
- **[NEW]** Added dual-horizon quota tracking for both 5-hour rolling limits and 7-day weekly Argon caps.
- **[NEW]** Added automatic subscription tier detection for [ultra], [pro], [plus], and [free] Google AI plans.
- **[NEW]** Built an interactive TUI dashboard running inside an isolated Alternate Screen Buffer.
- **[FIX]** Added automatic background OAuth access-token refresh before session expiry.

## [v1.0.0]

- **[NEW]** Published official scoped release @8w6s/atc on the public npm registry.
- **[NEW]** Added "atc models [--refresh]" to probe live Antigravity backend model catalogs from the highest-tier account.
- **[NEW]** Added "atc flex" for one-step mapping of Claude 3.7 Sonnet and Claude 3 Opus aliases to Gemini backends.
- **[NEW]** Added "atc daemon" for deep process health, port binding, PID, and HTTP round-trip latency diagnostics.
- **[NEW]** Added "atc accounts" table listing account IDs, plan badges, 5h-Cap percentages, and Weekly quota status.
- **[NEW]** Added "atc changelog" interactive book viewer with version search and automatic ~/.config/atc/CHANGELOG.md sync.
- **[NEW]** Added "atc update" to check npm registry versions, install updates, and restart the background proxy daemon.
- **[NEW]** Added "atc defuse" and "atc uninstall" lifecycle commands for clean Windows Startup and Claude Code removal.
- **[NEW]** Added "atc settings" / "atc config" shortcut to jump straight into Engine Settings, including Secret API Key sync.
- **[SECURITY]** Removed embedded Google OAuth client secrets from source code and moved custom OAuth storage to ~/.config/atc/config.json.
- **[CHANGED]** Streamlined Model Mappings by removing 28 auto-generated legacy model aliases and adding "atc mapid" ("atc map").
- **[FIX]** Resolved "--" 5h-Cap and "n/a" Weekly quota display regressions across the TUI dashboard and terminal status view.
- **[REMOVED]** Removed 15,000+ lines of deprecated WebUI assets (public/, src/webui/) and unused CSS build dependencies.

## [v1.0.1]

- **[NEW]** Isolated per-account HTTP/1.1 TLS connection pools (src/utils/upstream-transport.js) with jittered burst pacing and hourly request circuit breakers.
- **[NEW]** Aligned upstream User-Agent, Go-style transport headers, and OAuth metadata with native Antigravity 2.28.2 client behavior while scrubbing third-party client prompt markers.
- **[NEW]** Expanded Load Balancer to 10 built-in modes with live risk badges ([safest] to [high-risk]): Single-Account Lock, Daily Primary + Standby, Workday 2x12h Shift, Idle-Aware Session Shift, Weekly-Cap Preserver, Sticky Drain-to-Floor, Gradual Clone Warm-Up, Pipelined Quota Shift, Hybrid Smart Score, and Round-Robin.
- **[NEW]** Added interactive Custom Load Balancer Profile Builder ([N] New, [E] Edit, [D] Delete) with a live risk meter persisted in config.customModes.
- **[NEW]** Redesigned Engine Settings into a balanced 4-tab, 3-column table covering 27 real Anti-Ban, Pool & Failover, UI & Tips Banner, and Network & Daemon parameters.
- **[NEW]** Added a high-contrast, zero-flicker Safety & Operational Tips Ribbon (Ctrl+D for full guide, X to hide/show, startup toggle in Settings) including clone/family-slot risk guidance.
- **[NEW]** Added CLI hygiene and observability commands: "atc doctor [--fix]", "atc stats", "atc logs [-f]", and "atc lock [on|off]", plus local /v1/messages/count_tokens estimation.
- **[CHANGED]** Redesigned Model Mappings into a 3-tab aligned table (Claude Code Slots, Custom Aliases, Quick Presets) with instant inline editing and arrow-key backend cycling.
- **[CHANGED]** Ordered "atc changelog" chronologically from oldest release to newest release with 100% English release notes, vertical scrolling, and [L] Latest / [F] Oldest shortcuts.
- **[CHANGED]** Eliminated the 18-request TUI polling storm via cached /health responses, 300s quota TTLs, single-flight deduplication, and sequential jittered account probes.
- **[CHANGED]** Separated HTTP 403 classification into [verify-req] (browser challenge), [banned] (ToS lock stopping token refresh loops), and invalid_grant, plus readable 2-line account action shortcuts.
- **[FIX]** Fixed ConPTY sub-screen layer overlap in Model Mappings caused by shadowed sub-screen state and scrollback-clear escape sequences.
- **[FIX]** Fixed right-hand box border (│ / ║) misalignments across Changelog Book, TUI sub-screens, CLI banners, and daemon startup output using ANSI-aware display-width measurement.
- **[FIX]** Hardened Windows atomic accounts.json writes with per-PID temp files and EPERM retry/fallback logic during concurrent TUI and daemon saves.
- **[NEW]** Native Claude Desktop integration: automatic MCP configuration synchronization, path discovery across Windows, macOS, and Linux, and dedicated one-click launcher scripts ("atc desktop setup / status / launch").
- **[NEW]** Outbound Proxy IP Pool engine (src/utils/proxy-pool.js) with sticky-per-account consistency, round-robin, and random strategies to eliminate Google IP clustering and bulk account bans.
- **[NEW]** HTTP CONNECT tunneling over isolated per-account TLS sockets with automatic health tracking, error cooldowns, and direct-IP fallback.
- **[NEW]** Redesigned Settings & Model Mappings TUI with clean arrow-key tab navigation ([←/→]), single-key toggles ([Enter / Space]), and removal of numbered prefixes.
- **[NEW]** Enhanced high-contrast Safety Tips banner with dual-tone background styling, zero-flicker fixed viewport dimensions, and an explicit startup toggle in Settings.
- **[SECURITY]** Guarded streaming mid-flight retries: prevented duplicate message_start event emissions during disconnects and removed synthetic end_turn fallbacks.
- **[SECURITY]** Hardened account configuration storage: preserved corrupted configurations as timestamped backups and enabled automatic .bak recovery with POSIX 0600 permissions.
- **[SECURITY]** Enhanced upstream error parsing: mapped Google Cloud Code SAFETY, BLOCKLIST, and MALFORMED_FUNCTION_CALL finishes to proper refusal/stop_sequence events.
- **[FIX]** Fixed Model Mappings ConPTY layer overlap by introducing synchronous alternate buffer flushing and arrow-key tab switching without numeric hotkey clutter.
- **[FIX]** Fixed right border misalignment (|) in Model Mappings and TUI header boxes using strict column padding and Unicode box-drawing glyphs.
- **[FIX]** Eliminated duplicate action rows in Engine Settings and restored clean, balanced spacing across all categories.

## [v1.0.2] (Latest)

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
- **[FIX]** Restored Cloud Code compatibility with current Claude Code: the caller's system prompt now rides in the first user turn instead of `systemInstruction` (which cloudcode-pa answers with an opaque 429 RESOURCE_EXHAUSTED), `systemInstruction` carries only the Antigravity identity (`cloakMode` / `ANTIGRAVITY_CLOAK_MODE`: strip/neutral/none/legacy), and Claude Code / Anthropic identity strings are scrubbed whole-word from the caller prompt.
- **[FIX]** `functionResponse.name` now carries the real tool name instead of the synthetic `toolu_*` id, and failed tool results keep `is_error` semantics for Gemini models via the `error` response key.
- **[FIX]** Tool schema cleaning runs in a single linear pass (enum/constraint hints no longer duplicate once per nesting level) and rejects tool definitions nested more than 128 levels deep.
- **[CHANGED]** `loadCodeAssist` project discovery tries the prod endpoint before daily (better for fresh/unprovisioned accounts), and the fallback Antigravity User-Agent version is 2.32.0 so current models are not hidden on machines without a local Antigravity install.
- **[FIX]** Ban classification is now narrow: only Google's ToS-disabled pairing ("has been disabled" + "violation of terms of service") marks an account [banned] and locks refresh. Project/service-level 403 markers (`service_disabled`, `terms_of_service`, `policy_violation`) no longer permanently lock accounts that were never banned, and the new `atc unban <id|email>` command clears a saved ban/invalid mark so an account can be probed again after Google lifts a restriction.
- **[FIX]** A generic 403 no longer marks the account invalid or halts rotation: only a true ToS ban or a VALIDATION_REQUIRED checkpoint does. Other 403s (project/endpoint-level PERMISSION_DENIED) fall through to the next endpoint in the message/streaming handlers, `fetchAvailableModels` and `loadCodeAssist`, matching antigravity-claude-proxy. This was the other half of healthy accounts showing as [banned] with plan [unknown].

- **[FIX]** A 403 `SERVICE_DISABLED` answer ("Cloud Code Private API has not been used in project ... before or it is disabled") now self-heals: atc drops the account's stored project id, rediscovers the managed project and retries the request once, instead of failing every model fallback with the same project error.
- **[CHANGED]** `atc init` now requires your own Google Cloud project ID (`atc init --project <id>`, interactive prompt, or `ATC_PROJECT_ID`/`GOOGLE_CLOUD_PROJECT`); the proxy refuses to start/serve without one, and the configured project is actually used for every Cloud Code request (the old Custom GCP Project setting was dead config). Guide: `docs/PROJECT-SETUP.md`.
- **[CHANGED]** `atc init` and `atc login` now include the OAuth client step: if no client id/secret is configured, atc prints how to create a Desktop-app OAuth client in your project (consent screen External, add yourself as test user, Clients -> Create Client) and prompts for the values (secret input hidden), instead of login dying with "Google OAuth credentials not configured".
- **[FIX]** Manual edits to `~/.config/atc/config.json` (e.g. `modelMapping`) are picked up by the daemon on the next request via an mtime check, no restart or `/reload` call needed.
