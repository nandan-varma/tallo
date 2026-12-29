# Tallo Sweep (macOS menu bar app)

A menu-bar app that keeps the catalogue fresh on its own. It runs the sweep (`tallo sweep start`): one sweep keeps
topping up its lanes while boards come due, and ends when every lane is idle and nothing more is due. It shows how long
ago the whole catalogue was last completed, and pauses by itself when the Mac sleeps, goes offline, runs hot or
(optionally) runs low on battery. macOS 27 or later; the interface uses Liquid Glass.

It is a thin controller. It starts the runner as a child process, reads the files the sweep writes
(`~/Library/Logs/tallo/sweep/`: `status.json`, `events.jsonl`, `freshness.json`, `boards-index.json`, `passes.jsonl`) and
orders it through `control.json` and `boards.json`. A sweep that is already running (started from a terminal, or by the
app before it restarted) is adopted rather than started twice. The app and the runner write only inside that folder.

## Keep refreshing

On by default. A sweep costs real requests to other people's job boards (a Greenhouse board is one request, a Workday
board about 1,450), so the app never starts one just to run it. It plans from `plan.json`, which the read-only look
(`sweep start --dry-run`, one query to Tallo's own API, no job board touched) writes: for every lane, how many boards
a sweep would take at each hour from two days ago to two days ahead, by the runner's own rules. Settings > Schedule:

- A board is refreshed once it is older than its interval: 24 hours by default on both light lanes (Greenhouse,
  Lever, Ashby, SmartRecruiters, small ATSs) and heavy ones (Workday, Oracle and iCIMS, big employers' own sites);
  heavy lanes can be set to wait longer. These are the runner's `--stale-hours` and `--heavy-stale-hours`; a board
  is never collected sooner. The server decides when a board is due (every board is due daily).
- A sweep starts once 200 boards are due, or once a due board has waited 12 hours, and never sooner than 30 minutes
  after the last sweep. Once running, it keeps looking for boards that came due (at most every 30 minutes) and tops
  up any idle lane, so one process can run for days; it ends only when every lane is idle and a look finds nothing
  more due. Between sweeps the status line says when the next starts and why.
- A board whose last run failed waits out the server's back-off (1, 3, 6 hours, then a day) instead of being retried
  at every refill, so a host that is refusing is not asked again and again.
- Collect now (Boards window) runs at most 5 boards at once and never a board completed in the last hour.

The plan is looked at again hourly while the app waits, and right after each sweep ends. If the look fails, no sweep
starts by itself, and the popover says so. Pause means paused until Resume, across relaunches; it is saved apart from
the automatic holds below, which are never saved and lift themselves. Stop and Quit leave the next launch to start again.

The menu bar shows a state glyph and the share of boards updated in the last 24 hours (`92%`), the sweep's daily goal.
The glyph turns to a warning when 90% of boards pass 10 days, and a notification goes out then (Tallo hides a board's
postings after 14 days without a complete listing). The popover is built around a freshness ring (the same share in the
middle, a segment per age group: today, this week, aging, stale, never), the phase with one short value line (time left
lives here only) and round glass Pause/Resume/Start and Stop/Refresh controls plus the Auto chip for Keep refreshing.
Below are a compact problem banner with its fix, this pass (boards done, failed or stuck, a progress bar; the row budget
once it passes 80%) or the next pass as one row, and the lanes as one grouped list. Lanes that want a look stay open:
working ones (boards done and time left, or how long a one-board lane has run), held or off ones, ones past the 10-day
line and ones with failures not yet marked seen. The rest fold into one row with their combined share, and the fold is
remembered. Failure counts are grey once seen and orange only while new. Selecting a lane
opens its detail page (Collect, Hold, Boards at once, in-flight boards, requests and rate limits, failing boards with
Mark as Seen, and the last error while a sweep runs) inside the popover; the Activity page holds the event log. Progress,
counts and the fold animate, and stay still under Reduce Motion. The footer has
icon-only Boards, Activity, Settings, More and Quit buttons. Explanations live in tooltips and VoiceOver.

Where the numbers come from, with no extra queries: the runner writes `freshness.json` (aggregates, overall and per
lane) and `boards-index.json` (every board: lane, last completed time, last status, pinned, skipped) when a sweep starts
and keeps them current as boards finish and as refills top lanes up. While no sweep runs, because you paused or turned
Keep refreshing off, the app runs `sweep start --dry-run` at most every 30 minutes: one `GET /v1/sources`, the same list
a sweep starts with, which collects nothing and refreshes those two files. "Time left" is the longest lane estimate for
the work it has now, "unknown" or "at least" when a lane has no rate yet; a long-running sweep gets more work as boards
come due. The next sweep is "up to N boards": the index cannot see which boards a sweep would skip for being
recently empty. Its duration is scaled from the last sweep that took 20 boards or more. The sweep's own output goes to
`app-process.log`, rotated to `app-process.log.1` past 20 MB (copytruncate, at start and about hourly) so a multi-day
process cannot fill the disk.

Boards on a platform no lane collects (a few, at the time of writing) are counted apart: only `tallo sync` refreshes them.

## Controls

- Per lane (select its row): collect it or not, hold it for now, boards at once. These are `tallo sweep set` orders
  written to `control.json`, so they also hold for the next refill and the next sweep.
- Popover: the main round button is Pause, Resume or Start (Try Again after a failed start); beside it Stop while a sweep
  runs (Stop Now while it drains) or Refresh Now between sweeps (⌘R). The Auto chip toggles Keep refreshing. A problem
  banner carries the button that fixes it, such as using a tallo checkout found in a usual place, with secondary
  actions in its menu. The footer has Boards (⌘B), Activity, Settings (⌘,), More (Refresh Now, Stop This Pass, Open in
  Window, Show Sweep Files) and Quit (⌘Q).
- Per board (Boards window): a table sortable by name, platform, lane, age and status; search; filter by lane, stale,
  failed, pinned, skipped. Select several and right-click (or use the bar below) to pin, skip, copy IDs or collect
  now (up to 5 boards at a time, each is its own runner process; double-click collects one). Pin runs the board first in its lane,
  now if a sweep runs; Skip never runs it. They are saved in `boards.json` (`{"pinned": [...], "skipped": [...]}`), which the runner
  reads at the start of a sweep and again with the control file every 3 seconds. Pin orders boards, it never makes a fresh board due.
  The run button collects one board now (`tallo sync --source <id>`) and shows how it went.
- Lane tuning set by hand in `control.json` (concurrency, ceiling, per host, gap) is listed in Settings > Runner >
  Lane tuning, where Reset and Reset All remove it so the next sweep starts from what the runner has learned.
- The row budget (Settings > Schedule) is `budget.maxRowsWritten` in the control file.

## Running in the background

The app is built to sit in the menu bar all day without being noticed:

- It reads the sweep's files every 2 seconds only while the popover or the window is on screen and a sweep runs, every
  5 seconds while one of the two holds, and once a minute otherwise. While the Mac sleeps it does not read at all, and
  it reads at once on wake. Reads are scheduled with a 20% tolerance so macOS can batch the wake-ups.
- Sleep, wake, the network, Low Power Mode, heat and the battery all arrive as system notifications (the battery
  through IOKit's power-source notification); no timer polls them.
- The activity log is read only while the popover is open; the 2 MB board list only while the Boards window is open,
  and only when the runner rewrote it.
- The runner runs at utility quality of service and the read-only catalogue look at background, so macOS keeps them
  on efficiency cores when it can and they never compete with your work.
- The menu-bar label redraws when the minute or the state changes, nothing more: no animations, no timeline.

## Build and run

```sh
cd apps/mac
xcodegen generate                      # project.yml -> TalloSweep.xcodeproj (not committed)
helpers xcode build . --opts '{"scheme":"TalloSweep"}'
swift test                             # the logic package: status format, control file, pause rules
xcodebuild test -project TalloSweep.xcodeproj -scheme TalloSweep -destination 'platform=macOS'   # the model tests; runs inside the app, which does not start sweeps under test
```

Install a Release build with `xcodebuild -project TalloSweep.xcodeproj -scheme TalloSweep -configuration Release
-derivedDataPath build build`, then copy `build/Build/Products/Release/TalloSweep.app` to `/Applications`. It does not open at login unless you turn on
Settings > General > Open at login.

`--sweep-dir <folder>` points the app at another set of sweep files, and `--show-dashboard` opens the window at
launch: both are for trying it without a real sweep.

## Layout

- `Sources/TalloSweepKit` (package, no UI): `SweepStatus` (reads `status.json` leniently), `ControlFile` (writes
  `control.json` the way the CLI does), `PauseCoordinator` (the pause rules as a pure state machine), `RefreshPolicy`
  (when the next sweep starts), `DuePlan` (how many boards come due per lane and hour), `PollCadence` (how often the
  app reads the sweep's files), `Freshness`, `BoardEntry`, `BoardChoices` and `PassRecord` (the catalogue files),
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
| Low Power Mode is on | when it is turned off |
| The Mac runs hot | when it cools |
| The sweep holds itself at its row budget | never by itself: raise the budget in Settings |

Pausing stops new boards from starting; boards already running finish. Display sleep and screen lock do not pause.
Boards caught mid-run by a sleep or a pause are retried without counting as a failed attempt (the runner notices the
freeze itself). Right after a wake the app does not call the sweep "Not responding" for a status written before the
sleep: its silence counts from the wake.
The app holds a power assertion while seeding so the Mac does not idle-sleep (the sweep is started with
`--no-caffeinate` so that pausing lets the Mac sleep); closing the lid on battery still sleeps.
