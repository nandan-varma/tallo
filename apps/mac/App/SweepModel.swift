import AppKit
import Foundation
import Observation
import TalloSweepKit

/// Everything the menu bar shows and every action it offers. It owns the sweep process when the app started it,
/// and adopts one that is already running (started from a terminal, or by the app before it was restarted).
@MainActor
@Observable
final class SweepModel {
  /// What the sweep is doing, for the icon and the headline.
  enum Phase: Equatable {
    case idle
    case starting
    /// Between passes: the next one starts at this time.
    case waiting(Date)
    case running
    case held(PauseReason)
    case draining
    case finished
    case stopped
    case unresponsive
    case failed(String)
  }

  // MARK: Observed state

  private(set) var status: SweepStatus?
  private(set) var health: SweepHealth = .notRunning
  private(set) var events: [SweepEvent] = []
  private(set) var pause = PauseCoordinator()
  private(set) var setupFailure: SetupFailure?
  /// The process could not be launched at all (the folder and Node were fine).
  private(set) var launchError: String?
  private(set) var lastExit: SweepProcess.Exit?
  private(set) var crashDetail = ""
  private(set) var isStarting = false
  private(set) var lastRead: Date?
  /// The current minute, for the menu bar's age. Changes once a minute, so the label redraws once a minute.
  private(set) var minute: Date = SweepModel.startOfMinute(.now)
  private(set) var loginItemError: String?
  private(set) var freshness: Freshness?
  private(set) var lastPass: PassRecord?
  /// What the control file orders for each lane, and the row budget it orders, if any.
  private(set) var laneControls: [String: ControlFile.LaneControl] = [:]
  private(set) var orderedBudget: Int?
  /// When the last pass ended, for the cooldown before the next.
  private(set) var lastEnded: Date?
  /// When the next pass starts, while one is scheduled.
  private(set) var nextStart: Date?
  /// Every board and the owner's pinned and skipped ones, once the Boards window has loaded them.
  private(set) var boards: [BoardEntry] = []
  private(set) var choices = BoardChoices()
  private(set) var boardRuns: [String: BoardRun] = [:]

  /// One board collected by hand from the Boards window.
  enum BoardRun: Equatable {
    case running
    case finished(ok: Bool, detail: String)
  }

  var settings: SweepSettings {
    didSet {
      guard settings != oldValue else { return }
      store.save(settings)
      pause.rules = settings.rules
      refreshKeepAwake()
    }
  }

  let paths: SweepPaths

  // MARK: Collaborators

  private let store: SettingsStore
  private let process = SweepProcess()
  private let keepAwake = KeepAwake()
  private let notifier = Notifier()
  private let signals = SystemSignals()
  private var control: ControlFile { ControlFile(url: paths.control) }

  private var tasks: [Task<Void, Never>] = []
  private var polls = 0
  private var stoppedByUser = false
  private var wasAlive = false
  private var announcedBudgetFor: Date?
  private var lastControlWrite: Date = .distantPast
  /// The pause came from outside the app (`tallo sweep pause`), so a resume from outside lifts it too.
  private var externalPause = false
  private var catalogueRun: SweepProcess?
  private var lastCatalogueAttempt: Date = .distantPast
  private var refreshCatalogueSoon = false
  private var boardProcesses: [String: SweepProcess] = [:]

  init(paths: SweepPaths = .standard, store: SettingsStore = SettingsStore()) {
    self.paths = paths
    self.store = store
    let loaded = store.load()
    settings = loaded
    pause = PauseCoordinator(rules: loaded.rules)
    if loaded.userPaused { pause.apply(.userPaused(true)) }
  }

  // MARK: Lifecycle

  /// Starts watching the Mac and the sweep's files. Called once, when the app opens.
  func begin() {
    guard tasks.isEmpty else { return }
    if settings.notifications.finished || settings.notifications.problems || settings.notifications.budget {
      notifier.requestPermission()
    }
    tasks.append(Task { [weak self] in await self?.pollForever() })
    tasks.append(
      Task { [weak self] in
        guard let signals = self?.signals else { return }
        for await event in signals.events() { self?.handle(event) }
      })
  }

  func end() {
    // An automatic hold (offline, asleep) must not outlive the app: a sweep left running would stay paused for good.
    if case .alive = health, pause.isPaused, !pause.reasons.contains(.user) { writeControl(paused: false) }
    tasks.forEach { $0.cancel() }
    tasks = []
    keepAwake.set(false)
  }

  // MARK: Derived

  var phase: Phase {
    switch health {
    case .ended(.finished): return resting(.finished)
    case .ended: return resting(.stopped)
    case .unresponsive: return .unresponsive
    case .alive:
      if status?.state == .draining { return .draining }
      if let reason = heldReason { return .held(reason) }
      return .running
    case .notRunning:
      if isStarting { return .starting }
      if let failure = launchFailureText { return .failed(failure) }
      return resting(.idle)
    }
  }

  /// No pass is running: held, or waiting for the next one, or (with Keep refreshing off) simply ended.
  private func resting(_ ended: Phase) -> Phase {
    if let reason = pause.primaryReason { return .held(reason) }
    if settings.keepRefreshing, !needsOwner { return .waiting(nextStart ?? .now) }
    return ended
  }

  /// A setup or launch problem that retrying cannot fix.
  private var needsOwner: Bool { setupFailure != nil || launchError != nil }

  /// Why the sweep is not starting boards, if it is not: our own reasons first, else a pause someone else set.
  var heldReason: PauseReason? {
    if let reason = pause.primaryReason { return reason }
    return status?.global.paused == true ? .user : nil
  }

  var isAlive: Bool {
    if case .alive = health { return true }
    if case .unresponsive = health { return true }
    return false
  }

  var isOwned: Bool { process.isRunning }

  /// A sweep this app can pause, stop or show: running, held, draining or starting.
  var isActive: Bool { isAlive || isStarting }

  private var launchFailureText: String? {
    if let failure = setupFailure { return failure.problems.first?.message ?? "Could not start." }
    if let launchError { return launchError }
    if let exit = lastExit, exit.status != 0, !exit.signalled, !stoppedByUser { return "Stopped with code \(exit.status)." }
    return nil
  }

  // MARK: Actions

  /// Starts a pass now, whatever the cooldown says.
  func start() {
    guard !isActive else { return }
    setupFailure = nil
    launchError = nil
    lastExit = nil
    crashDetail = ""
    stoppedByUser = false
    switch SweepCommand.make(settings: settings, paths: paths) {
    case .failure(let failure):
      setupFailure = failure
      if settings.notifications.problems {
        notifier.post(.problem, title: "Sweep did not start", body: failure.problems.first?.message ?? "")
      }
    case .success(let command):
      // Whatever an older run left in the control file must not decide how this one begins.
      writeControl(paused: pause.isPaused)
      do {
        try process.start(command, log: paths.processLog) { [weak self] exit in self?.processExited(exit) }
        isStarting = true
      } catch {
        launchError = error.localizedDescription
      }
    }
    refreshKeepAwake()
  }

  /// Stops starting new boards; boards running finish, and the sweep exits. A second call ends it at once.
  func stop() {
    guard isActive else { return }
    stoppedByUser = true
    if process.isRunning {
      process.interrupt()
    } else if let pid = status?.pid, pid > 0 {
      kill(pid_t(pid), SIGINT)
    }
  }

  func pauseByUser() {
    externalPause = false
    handle(.userPaused(true))
  }

  func resumeByUser() {
    externalPause = false
    handle(.userPaused(false))
    scheduleStep()
  }

  func openLogs() { NSWorkspace.shared.open(paths.directory) }

  func setLaunchAtLogin(_ enabled: Bool) {
    do {
      try LoginItem.set(enabled)
      loginItemError = LoginItem.needsApproval ? "Approve Tallo Sweep in System Settings > General > Login Items." : nil
    } catch {
      loginItemError = error.localizedDescription
    }
  }

  // MARK: Reading the sweep

  private func pollForever() async {
    while !Task.isCancelled {
      await refresh()
      scheduleStep()
      try? await Task.sleep(for: .seconds(2))
    }
  }

  /// Reads the sweep's files once and updates everything that follows from them.
  func refresh() async {
    polls += 1
    apply(await SweepReader.read(paths, includeEvents: polls % 3 == 1))
  }

  private func apply(_ snapshot: SweepSnapshot) {
    lastRead = .now
    let minute = Self.startOfMinute(.now)
    if minute != self.minute { self.minute = minute }
    if snapshot.status != status { status = snapshot.status }
    if snapshot.freshness != freshness { freshness = snapshot.freshness }
    if snapshot.lastPass != lastPass { lastPass = snapshot.lastPass }
    if snapshot.laneControls != laneControls { laneControls = snapshot.laneControls }
    if snapshot.budget != orderedBudget { orderedBudget = snapshot.budget }
    if let events = snapshot.events, events != self.events { self.events = events }
    let previous = health
    health = SweepHealth.evaluate(status: snapshot.status)
    if isAlive || health == .alive { isStarting = false }
    if case .alive = health { wasAlive = true }
    noteEnd(from: previous)

    followExternalPause()
    handle(.budgetHeld(status?.cost.budgetHeld ?? false))
    handle(.clock)
    notifyOnTransitions(from: previous)
    noticeStaleCatalogue()
    refreshKeepAwake()
  }

  /// Remembers when a pass ended: the clock the cooldown runs from. A finished pass left by an earlier run counts from
  /// when it wrote its last status.
  private func noteEnd(from previous: SweepHealth) {
    let wasRunning: Bool
    switch previous {
    case .alive, .unresponsive: wasRunning = true
    default: wasRunning = false
    }
    if wasRunning, !isAlive {
      lastEnded = .now
    } else if lastEnded == nil, case .ended(.finished) = health, let at = status?.updatedAt {
      lastEnded = at
    }
  }

  // MARK: Keeping the catalogue fresh

  /// Decides whether to start the next pass or look at the catalogue. Runs after every read of the sweep's files.
  func scheduleStep(now: Date = .now) {
    guard lastRead != nil else { return }  // not before the first read shows whether a sweep is already running
    let decision = RefreshPolicy.decide(
      keepRefreshing: settings.keepRefreshing, held: pause.isPaused, needsOwner: needsOwner, active: isActive,
      lastEnded: lastEnded, cooldown: Double(settings.cooldownMinutes) * 60, now: now)
    switch decision {
    case .startNow:
      nextStart = nil
      start()
    case .wait(let at):
      nextStart = at
    case .idle:
      nextStart = nil
    }
    if !isActive, decision == .idle || refreshCatalogueSoon { lookAtCatalogue(now: now) }
  }

  /// How often the catalogue numbers are refreshed by a read-only look when no pass is running.
  static let lookInterval: TimeInterval = 30 * 60

  /// One `sweep start --dry-run`: a single list query that collects nothing and rewrites the freshness files, so the
  /// numbers stay current while the sweep is paused or off.
  private func lookAtCatalogue(now: Date) {
    let due = refreshCatalogueSoon || freshness.map { now.timeIntervalSince($0.updatedAt) >= Self.lookInterval } ?? true
    guard catalogueRun == nil, due, now.timeIntervalSince(lastCatalogueAttempt) >= 60,
      !pause.reasons.contains(.offline), !pause.reasons.contains(.sleeping), !pause.reasons.contains(.settling),
      case .success(let command) = SweepCommand.make(settings: settings, paths: paths, kind: .dryRun)
    else { return }
    lastCatalogueAttempt = now
    refreshCatalogueSoon = false
    let run = SweepProcess()
    catalogueRun = run
    do {
      try run.start(command, log: paths.dryRunLog) { [weak self] _ in self?.catalogueRun = nil }
    } catch {
      catalogueRun = nil
    }
  }

  /// A posting disappears from search 14 days after its board's last complete listing: warn at 10.
  private func noticeStaleCatalogue() {
    let key = "tallo.sweep.staleNoticed"
    guard let freshness, freshness.isOverdue() else {
      if freshness != nil { UserDefaults.standard.set(false, forKey: key) }
      return
    }
    guard settings.notifications.stale, !UserDefaults.standard.bool(forKey: key) else { return }
    UserDefaults.standard.set(true, forKey: key)
    let days = Int((freshness.oldestAge() ?? 0) / 86_400)
    notifier.post(
      .problem, title: "The catalogue is getting old",
      body: "A board was last completed \(days) days ago. Tallo hides a board's postings after 14 days.")
  }

  /// A pause or resume made outside the app (`tallo sweep pause`, a sweep that was already paused when the app opened)
  /// is a decision too, so the app follows it instead of undoing it. The sweep takes a few seconds to report our own
  /// writes, so a difference that soon after one is just that lag.
  private func followExternalPause() {
    guard case .alive = health, let paused = status?.global.paused,
      Date.now.timeIntervalSince(lastControlWrite) > Self.reportLag
    else { return }
    if paused, !pause.isPaused {
      externalPause = true
      handle(.userPaused(true))
    } else if !paused, pause.reasons == [.user], externalPause {
      externalPause = false
      handle(.userPaused(false))
    }
  }

  /// How long the sweep may take to show a change we wrote to the control file (it reads every 3 seconds, writes
  /// its status every 5).
  private static let reportLag: TimeInterval = 10

  // MARK: Pausing

  func handle(_ event: PauseCoordinator.Event) {
    let before = pause
    pause.apply(event)
    guard pause != before else { return }
    // The owner's Pause outlasts a relaunch; the automatic holds do not.
    if case .userPaused = event { settings.userPaused = pause.reasons.contains(.user) }
    reconcileControl()
    refreshKeepAwake()
  }

  /// Makes the sweep's pause flag match what the rules say. Writing again is held back for a few seconds because the
  /// sweep reads the file every three, so the status needs time to catch up.
  private func reconcileControl() {
    guard case .alive = health, status?.global.paused != pause.isPaused else { return }
    guard Date.now.timeIntervalSince(lastControlWrite) > Self.reportLag else { return }
    writeControl(paused: pause.isPaused)
  }

  private func writeControl(paused: Bool) {
    lastControlWrite = .now
    do { try control.setPaused(paused) } catch { crashDetail = "Could not write the control file: \(error.localizedDescription)" }
  }

  private func refreshKeepAwake() {
    let busy = isActive && !pause.isPaused
    keepAwake.set(settings.keepAwake && busy)
    if case .alive = health { reconcileControl() }
  }

  // MARK: Process and notifications

  private func processExited(_ exit: SweepProcess.Exit) {
    lastExit = exit
    isStarting = false
    lastEnded = .now
    Task { [paths] in
      let tail = await SweepReader.logTail(paths.processLog)
      self.crashDetail = exit.status == 0 || stoppedByUser ? "" : tail
      if exit.status != 0, !exit.signalled, !self.stoppedByUser, self.settings.notifications.problems {
        self.notifier.post(
          .problem, title: "The sweep stopped unexpectedly", body: "Exit code \(exit.status). Open the app for details.")
      }
    }
  }

  private func notifyOnTransitions(from previous: SweepHealth) {
    // With Keep refreshing on, passes end all day: that is the normal state, not news.
    if case .ended(.finished) = health, wasAlive, previous != health, settings.notifications.finished,
      !settings.keepRefreshing
    {
      let done = status?.boardsDone ?? 0
      notifier.post(.finished, title: "Sweep finished", body: "\(done) boards done in \(Format.duration(Double(status?.elapsedSec ?? 0))).")
      wasAlive = false
    }
    if case .unresponsive = health, previous != health, settings.notifications.problems {
      notifier.post(.problem, title: "The sweep stopped reporting", body: "It is running but has not updated its status for a minute.")
    }
    if let status, status.cost.budgetFraction >= 0.8, announcedBudgetFor != status.startedAt,
      settings.notifications.budget
    {
      announcedBudgetFor = status.startedAt
      notifier.post(
        .budget, title: "Sweep budget at \(Int(status.cost.budgetUsedPct))%",
        body: "\(Format.count(status.cost.rowsWritten)) of \(Format.count(status.cost.budget)) rows written.")
    }
  }

  // MARK: Lane, budget and board controls

  /// Orders a lane through the control file, as `tallo sweep set <lane> key=value` does. The running sweep reads it
  /// within seconds; the next pass applies it when it starts.
  func setLane(_ lane: String, _ key: String, to value: Any) {
    do { try control.set(["lanes", lane, key], to: value) } catch {
      crashDetail = "Could not write the control file: \(error.localizedDescription)"
    }
    laneControls = control.lanes()
  }

  func setBudget(_ rows: Int) {
    do { try control.set(["budget", "maxRowsWritten"], to: rows) } catch {
      crashDetail = "Could not write the control file: \(error.localizedDescription)"
    }
    orderedBudget = control.maxRowsWritten()
  }

  /// The row budget in force: what the control file orders, else what the running sweep reports.
  var budget: Int? { orderedBudget ?? status.map(\.cost.budget).flatMap { $0 > 0 ? $0 : nil } }

  func loadBoards() async {
    guard let snapshot = await SweepReader.readBoards(paths) else { return }
    boards = snapshot.boards
    choices = snapshot.choices
  }

  func togglePin(_ id: String) { change { $0.togglePin(id) } }
  func toggleSkip(_ id: String) { change { $0.toggleSkip(id) } }

  private func change(_ edit: (inout BoardChoices) -> Void) {
    var next = choices
    edit(&next)
    do {
      try BoardChoicesFile(url: paths.boards).write(next)
      choices = next
    } catch {
      crashDetail = "Could not save boards.json: \(error.localizedDescription)"
    }
  }

  /// `tallo sync --source <id>` as a child process: collects that one board now, whatever its age.
  func runBoard(_ id: String) {
    guard boardRuns[id] != .running else { return }
    switch SweepCommand.make(settings: settings, paths: paths, kind: .board(id)) {
    case .failure(let failure):
      boardRuns[id] = .finished(ok: false, detail: failure.problems.first?.message ?? "Could not start.")
    case .success(let command):
      let log = paths.boardLog(id)
      try? FileManager.default.removeItem(at: log)
      let run = SweepProcess()
      boardProcesses[id] = run
      do {
        try run.start(command, log: log) { [weak self] exit in
          Task { await self?.boardFinished(id, exit: exit, log: log) }
        }
        boardRuns[id] = .running
      } catch {
        boardProcesses[id] = nil
        boardRuns[id] = .finished(ok: false, detail: error.localizedDescription)
      }
    }
  }

  private func boardFinished(_ id: String, exit: SweepProcess.Exit, log: URL) async {
    let tail = await SweepReader.logTail(log, lines: 4)
    boardProcesses[id] = nil
    let ok = exit.status == 0
    boardRuns[id] = .finished(ok: ok, detail: Self.summary(of: tail, ok: ok, status: exit.status))
    if ok { refreshCatalogueSoon = true }
  }

  /// The runner logs JSON lines; the last message says what happened.
  static func summary(of tail: String, ok: Bool, status: Int32) -> String {
    let messages = tail.split(separator: "\n").compactMap { line -> String? in
      guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
        return String(line)
      }
      return (object["error"] as? String) ?? (object["msg"] as? String)
    }
    let last = messages.last ?? ""
    return ok ? (last.isEmpty ? "Collected." : "Collected: \(last)") : "Failed (code \(status)). \(last)"
  }

  static func startOfMinute(_ date: Date) -> Date {
    Date(timeIntervalSinceReferenceDate: (date.timeIntervalSinceReferenceDate / 60).rounded(.down) * 60)
  }
}
