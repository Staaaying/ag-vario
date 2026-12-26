# Changelog

All notable changes to `ag-vario` are documented in this file.

## [0.4.1] - 2026-12-26 (`Antigravity v2.35.1 (local) · v2.39.0 (local + SSH) · v2.43.1 (local) · Node >=22.13.0`)

### Fixed
- Updated official Gemini pricing sync (`src/core/pricing-sync.js`) to parse AI Studio's new Markdown `{#id}` headings and `Standard` HTML `<table>` layout while preserving legacy Markdoc compatibility, section boundaries, and strict multi-tier/cache validation.
- Added built-in official pricing, model normalization, enum fallbacks (`1556`/`1557`), and `gemini_main` quota pool matching for **Gemini Helium**, plus dynamic key bridging between `gemini-4-<codename>` and `gemini-<codename>` (with exact dynamic keys taking precedence).
- Fixed partial pricing sync failures (`sources.gemini` or `sources.claude` failing individually) locking out automatic retries for 24 hours; failed vendors now retry after 6 hours and self-heal on restart.

## [0.4.0] - 2026-12-13 (`Antigravity v2.35.1 (local) · v2.39.0 (local + SSH) · Node >=22.13.0`)

### Added
- Read-only SSH remote window observability (`Session`, `Context`, `Subagents`, `Quota`, `Today`, and `Usage`) by reusing Antigravity's native `RemoteManager` / `SshConnection.callRemoteLs()` SOCKS5 tunnel — no extra SSH sessions, credentials, or remote server installation required.
- Fail-closed per-host backend isolation (`local` vs `ssh:<hostId>`) across IPC routing, quota/profile state, session/context/subagent views, and per-host incremental usage caches under `~/Library/Application Support/ag-vario/`.
- Incremental remote Language Server collector (`src/main/remote-collector.js`) with step/metadata offsets, single-flight sync, connection-epoch invalidation, and rollback cleanup.
- Comprehensive SSH remote collector, backend isolation, and installer regression test suites.

### Changed
- Hardened installer backup isolation with version + SHA archive naming, verified-before-backup ordering, and comment-masked SSH bridge anchor matching.
- Hardened remote avatar fetching with DNS private/loopback IP blocking.
- Updated `README.md` and `README.zh-CN.md` with SSH remote window documentation and verified baseline versions.

## [0.3.1] - 2026-11-25 (`Antigravity v2.35.1 · Node >=22.13.0`)

### Changed
- Raised minimum required Node.js version from `>=22.5.0` to `>=22.13.0`.
- Removed Gravatar email-hash fallback when resolving user avatars (now uses local custom avatars, host-reported `profilePictureUrl`, or local initials).
- Switched conversation database scanning and ASAR repacking/verification to incremental, time-sliced, and streaming implementations with split-slot caching and stricter HTTPS/path validation.

### Added
- Transparent privacy/outbound HTTPS, code-signing/restore, and installation troubleshooting notes in `README.md`, `README.zh-CN.md`, and `docs/DESIGN.md`.
- macOS GitHub Actions test workflow (`.github/workflows/test.yml`).

## [0.3.0] - 2026-11-25 (`Antigravity v2.35.1 · Node >=22.5.0`)

### Added
- Automatic Light/Dark host theme detection and live syncing across Shadow DOM components (`Native Frosted` Light theme palette).

### Fixed
- Promoted composer and topbar popovers to browser Top Layer (`popover="manual"`) to prevent split-pane occlusion and auto-close on host modal dialogs.
- Kept composer popovers left-aligned to triggers with horizontal pane-bounds clamping.

## [0.2.0] - 2026-11-25 (`Antigravity v2.35.1 · Node >=22.5.0`)

### Added
- Host-reported context compaction tracking (`CORTEX_STEP_TYPE_CHECKPOINT`, `chatStartMetadata`), compaction count inside the Context ring, and pre/post token delta notice in the Context popover.

### Changed
- Refined Usage `Model Breakdown` labels (`Est. Cost (USD)`) and upgraded the 30-day activity heatmap to 10×10 rounded squares.
- Normalized reasoning effort labels to lowercase (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`).

## [0.1.0] - 2026-11-24 (`Antigravity v2.35.1 · Node >=22.5.0`)

### Added
- Initial release with split-pane Chat Composer Bar (`Session`, `Context`, `Subagents`) and Window Titlebar (`Quota`, `Usage`).
- Read-only local SQLite + loopback RPC collection, daily official Gemini/Claude pricing sync, and lossless ASAR install/restore scripts.
