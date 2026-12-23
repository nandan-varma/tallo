# Tallo Sweep (macOS menu bar app)

A menu-bar app that keeps the catalogue fresh on its own. It runs the sweep (`tallo sweep start`) pass after pass, shows
how long ago the whole catalogue was last completed, and pauses by itself when the Mac sleeps, goes offline, runs hot or
(optionally) runs low on battery. macOS 27 or later; the interface uses Liquid Glass.

It is a thin controller. It starts the runner as a child process, reads the files the sweep writes
(`~/Library/Logs/tallo/sweep/`: `status.json`, `events.jsonl`, `freshness.json`, `boards-index.json`, `passes.jsonl`) and
orders it through `control.json` and `boards.json`. A sweep that is already running (started from a terminal, or by the
app before it restarted) is adopted rather than started twice. The app and the runner write only inside that folder.

## Keep refreshing

On by default. When a pass ends and you have not pressed Pause, the app waits the cooldown (Settings, 30 minutes) and
starts the next pass. A pass only takes boards older than the stale horizon (Settings, 20 hours), so a quiet pass is
one list query and a few seconds. Pause means paused until Resume, across relaunches; it is saved apart from the
automatic holds below, which are never saved and lift themselves. Stop and Quit leave the next launch to start again.

The menu bar shows a state glyph and the age of the oldest board (`3h`, `2d`): when every board had last been
completed at least once since. The glyph turns to a warning at 10 days, and a notification goes out then (Tallo hides a
board's postings after 14 days without a complete listing). The popover holds the catalogue card (age, median board
age, boards older than 10 days, an age bar), this pass (boards left, time left, rows against the budget; between passes,
the last pass and the next), the lanes with their controls, and Pause or Resume.

Where the numbers come from, with no extra queries: the runner writes `freshness.json` (aggregates, overall and per
lane) and `boards-index.json` (every board: lane, last completed time, last status, pinned, skipped) when a pass starts
and keeps them current as boards finish. While no pass runs, because you paused or turned Keep refreshing off, the app
runs `sweep start --dry-run` at most every 30 minutes: one `GET /v1/sources`, the same list a pass starts with, which
collects nothing and refreshes those two files. "Time left" is the longest lane estimate, "unknown" or "at least" when a lane
has no rate yet. The next pass is "up to N boards": the index cannot see which boards a pass would skip for being
recently empty. Its duration is scaled from the last pass that took 20 boards or more.

Boards on a platform no lane collects (a few, at the time of writing) are counted apart: only `tallo sync` refreshes them.

## Controls

- Per lane (tap a lane): collect it or not, hold it for now, boards at once. These are `tallo sweep set` orders written
  to `control.json`, so they also hold for the next pass.
- Per board (Boards window): search; filter by lane, stale, failed, pinned, skipped; sort by age. Pin runs the board first in its lane,
  now if a pass runs; Skip never runs it. They are saved in `boards.json` (`{"pinned": [...], "skipped": [...]}`), which the runner
  reads at the start of a pass and again with the control file every 3 seconds. Pin orders boards, it never makes a fresh board due.
  The run button collects one board now (`tallo sync --source <id>`) and shows how it went.
- The row budget (Settings > Sweep) is `budget.maxRowsWritten` in the control file.

## Build and run

```sh
cd apps/mac
xcodegen generate                      # project.yml -> TalloSweep.xcodeproj (not committed)
helpers xcode build . --opts '{"scheme":"TalloSweep"}'
swift test                             # the logic package: status format, control file, pause rules
xcodebuild test -project TalloSweep.xcodeproj -scheme TalloSweep -destination 'platform=macOS'   # the model tests; runs inside the app, which does not start passes under test
```

Install a Release build with `xcodebuild -project TalloSweep.xcodeproj -scheme TalloSweep -configuration Release
-derivedDataPath build build`, then copy `build/Build/Products/Release/TalloSweep.app` to `/Applications`. It does not open at login unless you turn on
Settings > General > Open at login.

`--sweep-dir <folder>` points the app at another set of sweep files, and `--show-dashboard` opens the window at
launch: both are for trying it without a real sweep.

## Layout

- `Sources/TalloSweepKit` (package, no UI): `SweepStatus` (reads `status.json` leniently), `ControlFile` (writes
  `control.json` the way the CLI does), `PauseCoordinator` (the pause rules as a pure state machine), `RefreshPolicy`
  (when the next pass starts), `Freshness`, `BoardEntry`, `BoardChoices` and `PassRecord` (the catalogue files),
  `SweepCommand` (the exact commands that start the runner), `SweepHealth`, `EventLog`, `SweepSettings`.
- `App` (SwiftUI): `SweepModel` ties the pieces together; `SystemSignals` turns sleep, wake, network, battery and
  heat into events; `SweepProcess`, `KeepAwake`, `Notifier` and `LoginItem` wrap the system; the views are the menu bar
  label, the popover, the settings and an optional window.
- `AppTests`: the model against a temporary folder standing in for a sweep.

## What pauses the sweep

| Reason | Resumes |
| --- | --- |
| You press Pause (saved: it survives a relaunch) | when you press Resume |
| The Mac sleeps (lid, Apple menu, idle) | on wake, after a short settle, once the network is back |
| No network | when the network returns |
| Battery below your floor (optional) | on power, or 5 points above the floor |
| The Mac runs hot | when it cools |
| The sweep holds itself at its row budget | never by itself: raise the budget in Settings |

Pausing stops new boards from starting; boards already running finish. Display sleep and screen lock do not pause.
The app holds a power assertion while seeding so the Mac does not idle-sleep (the sweep is started with
`--no-caffeinate` so that pausing lets the Mac sleep); closing the lid on battery still sleeps.
