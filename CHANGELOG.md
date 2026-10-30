# Cockpit Changelog

## [Initial Version] - {PR_MERGE_DATE}

- System metrics: CPU, memory, disk, and uptime
- Network throughput for the default or a chosen interface
- Battery percentage, state, and time remaining
- Codex rate-limit windows read from the signed-in Codex CLI, resolved via `PATH` (including Homebrew, `/usr/local/bin`, and `~/.local/bin` installs) or a configured path
- Claude five-hour and weekly usage read from Claude Desktop's local history
- Pace check on weekly quota cards: a marker for where an even burn rate would be and how far over or under it usage is
- Per-module visibility toggles, a configurable refresh interval, and byte/bit network units
