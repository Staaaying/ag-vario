# ag-vario

**English** · [简体中文](README.zh-CN.md)

[![macOS](https://img.shields.io/badge/platform-macOS-lightgrey.svg)](#quick-start)
[![Antigravity](https://img.shields.io/badge/Antigravity-v2.39.0-7db8e8.svg)](#quick-start)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-68c28c.svg)](#quick-start)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](#highlights)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, read-only observability plugin for **Antigravity Desktop on macOS** (local and SSH remote windows).

Named after a glider's *Variometer* — an instrument that shows altitude changes at a glance — `ag-vario` surfaces key runtime metrics in Antigravity with minimal performance and visual overhead.

---

## Screenshots

![Composer bar cards: Session, Context, and Subagents](assets/composer-cards.png)

![Independent composer bars across split panes](assets/split-pane.png)

<table>
  <tr>
    <td align="center" valign="top">
      <img src="assets/quota.png" width="350" alt="Titlebar Quota popover" /><br />
      <sub><strong>Quota</strong> — 5h / Weekly pools &amp; burn pace</sub>
    </td>
    <td align="center" valign="top">
      <img src="assets/usage.png" width="430" alt="Titlebar Usage popover" /><br />
      <sub><strong>Usage</strong> — 30-day heatmap, models &amp; top sessions</sub>
    </td>
  </tr>
</table>

---

## Highlights

- **Native look & feel**: Frosted-glass styling that adapts automatically to Antigravity's Dark and Light themes, with zero background rendering when panels are closed.
- **Strictly read-only**: Processes all session, context, and usage data locally without uploading conversations or telemetry; never modifies prompts, model settings, or host traffic.
- **Zero third-party dependencies**: Built solely on Node.js built-ins — no `npm install` needed — with bundled install and lossless restore scripts.
- **SSH remote windows**: Works out of the box in Antigravity SSH windows by reusing the host's native SOCKS5 tunnel with strict per-host isolation — no extra SSH connections or remote server installs.

---

## Features

### Chat Composer Bar (Per Session · Split-Pane Ready)
Shown in the bottom toolbar of every visible chat pane (supports 2 / 3 / 4 split panes independently):

- **`Session`**: Total session tokens, estimated API cost (USD), turns & steps, active model and reasoning effort, Cache / Input / Output breakdown with cache hit rate, average TTFT, output speed, and model time.
- **`Context`**: Context usage ring (`<50%` green, `50%–79%` orange, `≥80%` red, showing compaction count inside the ring when compacted); click to view compaction details and an estimated 5-category breakdown (`System Prompt`, `Skills & Rules`, `MCP Tools`, `Built-in Tools`, `Messages & Outputs`).
- **`Subagents`**: Active and total subagent count; click to inspect each subagent's status (`Running` / `Done` / `Error`), model, and context usage.

### Window Titlebar (Account-Wide)
- **`Quota`**: Dual rings for `5h` and `7d` remaining quota in the current model pool; click to view plan details, per-pool progress bars, reset countdowns, and weekly burn pace.
- **`Usage`**: Today's token total; click to view account info, period switching (`7 Days` / `30 Days` / `All`), 5 summary metrics (total tokens, estimated cost, daily average, per-chat average, daily model time), a 30-day activity heatmap (click a day to filter), model breakdown, and top 3 sessions.

---

## Quick Start

**Requirements**: macOS · Antigravity 2.0 Desktop (verified on `v2.35.1` local, `v2.39.0` local + SSH) · Node.js `>= 22.13.0` (zero dependencies, no `npm install` needed)

### Install

```bash
git clone https://github.com/Staaaying/ag-vario.git
cd ag-vario
npm run hud:install
```

After installing, **completely quit Antigravity (`Cmd+Q`) and reopen it**.

> Installs to `/Applications/Antigravity.app` by default; for a custom location, run `node scripts/install.js --target "<path-to-app.asar>"`.

### Update & Uninstall

```bash
# Update plugin (or reinstall after an Antigravity update)
cd ag-vario && git pull && npm run hud:install

# Uninstall and losslessly restore the original app.asar
cd ag-vario && npm run hud:restore
```

Restart Antigravity afterward to apply changes.

### Installing with an AI Assistant

Paste this into Antigravity:

> Clone `https://github.com/Staaaying/ag-vario` locally and install it following the README. Do not force-kill Antigravity; let me know when to restart manually.

---

## Notes

- **Privacy & network**: All session, context, and usage analytics run locally with no conversation or telemetry upload. The only outbound read-only HTTPS requests are daily syncs of the official Google (`ai.google.dev`) and Anthropic (`platform.claude.com`) public pricing pages (falling back to built-in rates offline) and fetching/caching the host-provided `profilePictureUrl` avatar (falling back to initials).
- **SSH remote windows**: SSH windows reuse Antigravity's existing remote tunnel to query the remote Language Server read-only, isolating profiles, quotas, sessions, and incremental caches per host (never mixing remote and local macOS data). Nothing needs to be installed on the remote server.
- **Cost & estimates**: Costs are estimated from public API rates (USD), priced per session using the first model called; the 5-category context breakdown is an estimate based on content size.
- **MCP category**: `MCP Tools` classification is implemented against the client's data schema, but has not yet been verified against a live MCP server.
- **Code signing & restore**: Installing patches `app.asar` and invalidates Antigravity's original app code signature; `npm run hud:restore` restores the original `app.asar` byte-for-byte and reinstates the official signature.
- **App updates & troubleshooting**: Updating Antigravity overwrites its application bundle—re-run `npm run hud:install` afterward. On write permission errors, check write access to `/Applications/Antigravity.app` (avoid `sudo`, which can leave cache files owned by `root`); if no clean `app.asar` source is found (e.g., after another injector), reinstall official Antigravity or pass `--clean-source <path>`.
- **Local storage**: Original backups and plugin caches are stored under `~/Library/Application Support/ag-vario/`, without writing to Antigravity's own data directory.

---

## Project Structure

```text
ag-vario/
├── src/
│   ├── core/       # Core calculations (usage, cost, quota, context breakdown)
│   ├── main/       # Read-only local & SSH remote data collection & main-process bridge
│   └── renderer/   # Titlebar & composer UI components
├── scripts/        # Installer & lossless restore scripts
├── test/           # Unit tests (npm test)
└── docs/           # Design specification
```

---

## Acknowledgements & License

- Low-level app injection and local API conventions reference [antigravity-context-viewer](https://github.com/elviscjn-cjn/antigravity-context-viewer) (MIT License).
- Released under the [MIT License](LICENSE).
