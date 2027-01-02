# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

agentsd — a Stream Deck plugin for orchestrating local AI agent usage. Early stages.

## Build & Test

Use npm scripts only — no Taskfile or Makefile.

- `npm run build` — rollup build → `com.paultyng.agentsd.sdPlugin/bin/plugin.js`
- `npm run watch` — rollup watch mode
- `npm run dev` — Stream Deck dev mode
- `npm run link` / `npm run unlink` — link/unlink plugin in Stream Deck
- `npm run hooks:install` / `npm run hooks:uninstall` — manage Claude Code HTTP hooks in `~/.claude/settings.json`
- `npm run debug:hooks` — interactive hook debug script

## Architecture

Claude Code HTTP hooks → Plugin HTTP server (127.0.0.1:9200) → SessionManager → Stream Deck button/dial updates.
No bridge daemon, no PTY parsing. PermissionRequest hooks hold HTTP response open (12h timeout) for approve/deny from hardware buttons.

### State machine

Sessions move through 5 states: `DISCONNECTED → IDLE → PROCESSING → AWAITING_PERMISSION / AWAITING_ELICITATION`.
Auto-created sessions (missed SessionStart) start as `IDLE`. Current-state guards prevent nonsensical transitions (e.g. tool events from DISCONNECTED).
PostToolUse intentionally stays in PROCESSING — Stop moves to IDLE.

### Key behaviors

- **Auto-foreground**: Elicitation and PermissionRequest events bring the session to the active slot.
- **Stale pruning**: Sessions with no activity for 60s are pruned (PRUNE_INTERVAL_MS = 60s check).
- **Permission timeout**: just under 12h (PERMISSION_TIMEOUT_MS). On timeout the hook is answered with `{}` so Claude Code shows its own prompt; the session stays AWAITING_PERMISSION (`permissionInTerminal`) until an event shows it was answered.
- **Background agents**: their PermissionRequests are never held, because Claude Code shows the terminal prompt only after the hook answers. They are tracked in `terminalPrompts` until the call settles or the agent stops, and shown on the deck only while `watchPermissionPrompt` sees a permission prompt open in the undocumented `<config dir>/sessions/<pid>.json`, or after a `permission_prompt` Notification. `scripts/permission-channel.mjs`, a stdio MCP server that Claude Code runs as a channel, relays them to `POST /relay`, which is held until the deck answers (`TerminalPrompt.answer`) or the prompt settles; it is matched to its session by parent process id. The agent kind comes from `requestShape` in the undocumented `agent-<id>.meta.json`; if it cannot be read, the request is held.
- **Action DI pattern**: A single `setManager()` call in `plugin.ts` wires the `SessionManager` into all `ManagedAction` subclasses via a shared module-level reference in `actions/base.ts`.
