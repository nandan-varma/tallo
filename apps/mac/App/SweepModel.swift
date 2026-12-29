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
  /// The last failed write of `control.json`, `boards.json` or the saved settings, shown whatever the phase;
  /// cleared by the next one that succeeds.
  private(set) var writeError: String?
  /// Sweep files that exist but could not be read or decoded on the last read, shown in the problem banner.
  private(set) var sweepReadErrors: [String] = []
  /// `boards.json` or `boards-index.json` could not be read on the last Boards load.
  private(set) var boardsReadErrors: [String] = []
  /// Saved settings could not be decoded at launch; stays shown until they are saved successfully.
  private(set) var settingsReadError: String?
  /// Every read failure the problem banner shows.
  var readErrors: [String] {
    sweepReadErrors + boardsReadErrors + [settingsReadError].compactMap { $0 }
  }
  private(set) var isStarting = false
  /// Passes this app has tried to start since launch, by itself or by hand.
  private(set) var startAttempts = 0
  private(set) var lastRead: Date?
  /// The current minute, for the menu bar's age. Changes once a minute, so the label redraws once a minute.
  private(set) var minute: Date = SweepModel.startOfMinute(.now)
  private(set) var loginItemError: String?
  private(set) var freshness: Freshness?
  /// When boards come due, from the last look at the catalogue: what the next pass is planned from.
  private(set) var plan: DuePlan?
  /// Why the next pass waits, while it does.
  private(set) var waitReason: RefreshPolicy.WaitReason?
  /// The last look at the catalogue failed: the plan cannot be refreshed, so no pass starts by itself.
  private(set) var lookError: String?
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
  private(set) var boardsByID: [String: BoardEntry] = [:]
  private(set) var boardRuns: [String: BoardRun] = [:]
  /// A tallo checkout found in a usual place, offered when the chosen folder has no runner.
  private(set) var suggestedRepo: String?
  /// Whether macOS lets the app post notifications; nil until asked.
  private(set) var notificationsAllowed: Bool?

  /// One board collected by hand from the Boards window.
  nonisolated enum BoardRun: Equatable, Sendable {
    case running
    case finished(ok: Bool, detail: String)
  }

  var settings: SweepSettings {
    didSet {
      guard settings != oldValue else { return }
      do {
        try store.save(settings)
        settingsReadError = nil
        if writeError?.hasPrefix(Self.settingsSaveErrorPrefix) == true { writeError = nil }
      } catch {
        noteWriteError("\(Self.settingsSaveErrorPrefix): \(error.localizedDescription)")
      }
      if settings.rules != oldValue.rules {
        let before = pause
        pause.rules = settings.rules
        // A rule just switched on applies to how the Mac is now, not at its next change.
        for event in SystemSignals.current() + [lastNetwork].compactMap({ $0 }) { pause.apply(event) }
        if pause != before { reconcileControl() }
      }
      refreshKeepAwake()
      // New horizons or lanes count other boards: the plan in hand no longer says what is due.
      if (settings.lanes, settings.staleHours, settings.heavyStaleHours)
        != (oldValue.lanes, oldValue.staleHours, oldValue.heavyStaleHours)
      {
        refreshCatalogueSoon = true
      }
      // The schedule may have changed (Keep refreshing, cooldown, batching): decide again now, not in a minute.
      readSoon()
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

  private var signalTask: Task<Void, Never>?
  private var pollTask: Task<Void, Never>?
  /// Which read loop is the current one; a loop that is no longer current stops at its next step.
  private var pollGeneration = 0
  /// The current loop is reading the files: it picks the pace for what changed itself when it finishes.
  private var reading = false
  /// The Mac is asleep or about to be: nothing to read, nobody to show it to.
  private var asleep = false
  /// When the Mac last woke: the sweep could not report while it slept, so its silence counts from here.
  private var wokeAt: Date?
  /// Popovers and windows showing the sweep right now.
  private var viewers = 0
  private var boardsModified: Date?
  private var stoppedByUser = false
  private var wasAlive = false
  private var announcedBudgetFor: Date?
  private var lastControlWrite: Date = .distantPast
  /// The pause came from outside the app (`tallo sweep pause`), so a resume from outside lifts it too.
  private var externalPause = false
  private var catalogueRun: SweepProcess?
  private var lastCatalogueAttempt: Date = .distantPast
  private var lastLogRotation: Date = .distantPast
  private var refreshCatalogueSoon = false
  private var boardProcesses: [String: SweepProcess] = [:]

  init(paths: SweepPaths = .standard, store: SettingsStore = SettingsStore()) {
    self.paths = paths
    self.store = store
    var settingsError: String?
    let loaded: SweepSettings
    do {
      loaded = try store.load()
    } catch {
      loaded = SweepSettings()
      settingsError = "Could not read saved settings: \(error.localizedDescription)"
    }
    settings = loaded
    pause = PauseCoordinator(rules: loaded.rules)
    if loaded.userPaused { pause.apply(.userPaused(true)) }
    if let settingsError {
      settingsReadError = settingsError
      SweepLog.model.error("\(settingsError, privacy: .public)")
    }
  }

  // MARK: Lifecycle

  /// Starts watching the Mac and the sweep's files. Called once, when the app opens.
  func begin() {
    guard signalTask == nil else { return }
    if settings.notifications.finished || settings.notifications.problems || settings.notifications.budget
      || settings.notifications.stale
    {
      notifier.requestPermission()
    }
    signalTask = Task { [weak self] in
      guard let signals = self?.signals else { return }
      for await event in signals.events() { self?.observe(event) }
    }
    readSoon()
  }

  func end() {
    // An automatic hold (offline, asleep) must not outlive the app: a sweep left running would stay paused for good.
    switch health {
    case .alive, .unresponsive:
      if pause.isPaused, !pause.reasons.contains(.user) { writeControl(paused: false) }
    default: break
    }
    signalTask?.cancel()
    signalTask = nil
    stopPolling()
    keepAwake.set(false)
  }

  /// The popover or the window came on screen: read now, and quickly while it stays.
  func viewerAppeared() {
    viewers += 1
    readSoon()
  }

  func viewerDisappeared() { viewers = max(0, viewers - 1) }

  var isVisible: Bool { viewers > 0 }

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
    defer { readSoon() }
    startAttempts += 1
    guard !isActive else { return }
    setupFailure = nil
    launchError = nil
    lastExit = nil
    crashDetail = ""
    stoppedByUser = false
    // Lanes the control file turned off or holds are left out: a held lane in the pass would keep it from ending.
    var run = settings
    if let lanes = batching.lanes {
      guard !lanes.isEmpty else {
        launchError = Self.noLanesOn
        return
      }
      run.lanes = lanes
    }
    switch SweepCommand.make(settings: run, paths: paths) {
    case .failure(let failure):
      noteSetupFailure(failure)
    case .success(let command):
      // Start a new log once it has grown past the cap; the child opens it with O_APPEND.
      rotateProcessLog()
      // Whatever an older run left in the control file must not decide how this one begins.
      writeControl(paused: pause.isPaused)
      do {
        try process.start(command, log: paths.processLog) { [weak self] exit in self?.processExited(exit) }
        isStarting = true
      } catch {
        launchError = error.localizedDescription
        SweepLog.model.error("Could not launch the sweep: \(error.localizedDescription, privacy: .public)")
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

  /// The runner cannot be started: shown in the popover with its fix, and posted once.
  private func noteSetupFailure(_ failure: SetupFailure) {
    guard failure != setupFailure else { return }
    setupFailure = failure
    let wrongFolder = failure.problems.contains {
      switch $0 {
      case .repoMissing, .runnerMissing: true
      case .credentialsMissing, .nodeMissing: false
      }
    }
    suggestedRepo = wrongFolder ? RepoLocator.find().flatMap { $0 == settings.repoPath ? nil : $0 } : nil
    if settings.notifications.problems {
      notifier.post(.problem, title: "Sweep cannot start", body: failure.problems.first?.message ?? "")
    }
  }

  /// Uses another tallo checkout and clears the problem it fixes; Keep refreshing starts a pass from it.
  func useRepo(_ path: String) {
    settings.repoPath = path
    clearSetupProblem()
  }

  /// Forgets a setup or launch problem so the next pass is tried again (after the owner changed a setting).
  func clearSetupProblem() {
    setupFailure = nil
    launchError = nil
    suggestedRepo = nil
    readSoon()
  }

  /// What is wrong with the setup right now, without starting anything. Empty when a pass could start.
  func setupProblems() -> [SetupProblem] {
    switch SweepCommand.make(settings: settings, paths: paths, kind: .dryRun) {
    case .success: []
    case .failure(let failure): failure.problems
    }
  }

  func refreshNotificationStatus() async {
    notificationsAllowed = await notifier.isAllowed()
  }

  func openNotificationSettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
      NSWorkspace.shared.open(url)
    }
  }

  func setLaunchAtLogin(_ enabled: Bool) {
    do {
      try LoginItem.set(enabled)
      loginItemError = LoginItem.needsApproval ? "Approve Tallo Sweep in System Settings > General > Login Items." : nil
    } catch {
      loginItemError = error.localizedDescription
    }
  }

  // MARK: Reading the sweep

  /// Reads now, then at the pace `PollCadence` sets: quickly while someone looks or a pass runs, once a minute
  /// otherwise, never while the Mac sleeps. Waking early only restarts a loop that is waiting or stopped; a read in
  /// progress picks the new pace itself when it ends.
  func readSoon() {
    // Not before `begin()`: the tests drive the model by hand and must not get a read loop that starts passes.
    guard signalTask != nil, !asleep, !reading else { return }
    restartPolling()
  }

  /// Replaces the read loop with a new one that reads at once. Each loop owns a generation: a superseded loop drops
  /// what it read and touches nothing, so two loops never interleave.
  private func restartPolling() {
    stopPolling()
    let generation = pollGeneration
    pollTask = Task { [weak self] in await self?.pollLoop(generation) }
  }

  private func stopPolling() {
    pollGeneration += 1
    pollTask?.cancel()
    pollTask = nil
    reading = false
  }

  private func isCurrent(_ generation: Int) -> Bool { generation == pollGeneration && !Task.isCancelled }

  private func pollLoop(_ generation: Int) async {
    while isCurrent(generation) {
      reading = true
      let snapshot = await SweepReader.read(paths, includeEvents: isVisible || lastRead == nil)
      guard isCurrent(generation) else { return }
      reading = false
      apply(snapshot)
      scheduleStep()
      let next = [nextStart, pause.settlesAt].compactMap { $0?.timeIntervalSinceNow }.min()
      guard let interval = PollCadence.interval(visible: isVisible, active: isActive, asleep: asleep, nextEvent: next)
      else { return }
      // A wake-up for something scheduled is not batched: it would start the pass late.
      let scheduled = next.map { $0 <= interval } ?? false
      let tolerance = scheduled ? 0 : PollCadence.tolerance(for: interval)
      try? await Task.sleep(for: .seconds(interval), tolerance: .seconds(tolerance))
      // A cancelled sleep is how the loop is replaced or stopped; the loop condition ends it.
    }
  }

  /// Reads the sweep's files once and updates everything that follows from them.
  func refresh() async {
    // The activity log is only shown in the popover, so it is read only while someone looks (and once at launch).
    apply(await SweepReader.read(paths, includeEvents: isVisible || lastRead == nil))
  }

  /// The last network change: the path monitor only reports changes, so a rule switched on later needs it.
  private var lastNetwork: PauseCoordinator.Event?

  /// A system event: feeds the pause rules, and stops or restarts the reading around sleep.
  private func observe(_ event: PauseCoordinator.Event) {
    // The sleep flag changes first, so the read that `handle` asks for follows the new state.
    switch event {
    case .willSleep:
      asleep = true
      stopPolling()
    case .didWake:
      asleep = false
      wokeAt = .now
    case .network:
      lastNetwork = event
    default:
      break
    }
    handle(event)
    if event == .didWake { readSoon() }
  }

  private func apply(_ snapshot: SweepSnapshot) {
    lastRead = .now
    let minute = Self.startOfMinute(.now)
    if minute != self.minute { self.minute = minute }
    let previousFreshness = freshness
    if snapshot.status != status { status = snapshot.status }
    if snapshot.freshness != freshness { freshness = snapshot.freshness }
    if snapshot.plan != plan { plan = snapshot.plan }
    if snapshot.lastPass != lastPass { lastPass = snapshot.lastPass }
    if snapshot.laneControls != laneControls { laneControls = snapshot.laneControls }
    if snapshot.budget != orderedBudget { orderedBudget = snapshot.budget }
    if let events = snapshot.events, events != self.events { self.events = events }
    if snapshot.readErrors != sweepReadErrors { sweepReadErrors = snapshot.readErrors }
    let previous = health
    health = SweepHealth.evaluate(status: snapshot.status, awakeSince: wokeAt)
    if isAlive || health == .alive { isStarting = false }
    if case .alive = health { wasAlive = true }
    if isAlive, Date.now.timeIntervalSince(lastLogRotation) >= LogRotation.checkInterval {
      rotateProcessLog()
    }
    noteEnd(from: previous)

    followExternalPause()
    handle(.budgetHeld(status?.cost.budgetHeld ?? false))
    handle(.clock)
    notifyOnTransitions(from: previous)
    noticeStaleCatalogue()
    if snapshot.freshness != previousFreshness {
      reconcileSeenFailing(from: previousFreshness, to: snapshot.freshness)
    }
    refreshKeepAwake()
  }

  /// Lowers a seen baseline when a lane's failing count drops, and logs every change of a lane's failing count.
  private func reconcileSeenFailing(from old: Freshness?, to new: Freshness?) {
    guard let new else { return }
    let previous = old?.lanes ?? [:]
    var seen = settings.seenFailing
    for name in SweepStatus.Lane.sortedNames(Array(new.lanes.keys)) {
      guard let lane = new.lanes[name] else { continue }
      let oldFailing = previous[name]?.failing ?? 0
      let oldBaseline = seen[name] ?? 0
      var newBaseline = oldBaseline
      if let stored = seen[name], lane.failing < stored {
        newBaseline = lane.failing
        if newBaseline == 0 { seen.removeValue(forKey: name) } else { seen[name] = newBaseline }
      }
      if lane.failing != oldFailing || newBaseline != oldBaseline {
        logFailing(name, old: oldFailing, new: lane.failing, oldBaseline: oldBaseline, newBaseline: newBaseline)
      }
    }
    if seen != settings.seenFailing { settings.seenFailing = seen }
  }

  /// Records the lane's current failing count as seen, so only failures above it keep showing in orange.
  func markLaneSeen(_ lane: String) {
    let failing = freshness?.lanes[lane]?.failing ?? 0
    let oldBaseline = settings.seenFailing[lane] ?? 0
    if failing == 0 {
      settings.seenFailing.removeValue(forKey: lane)
    } else {
      settings.seenFailing[lane] = failing
    }
    logFailing(lane, old: failing, new: failing, oldBaseline: oldBaseline, newBaseline: failing, reason: "marked as seen")
  }

  private func logFailing(
    _ lane: String, old oldFailing: Int, new newFailing: Int, oldBaseline: Int, newBaseline: Int, reason: String? = nil
  ) {
    let suffix = reason.map { " (\($0))" } ?? ""
    let line = "lane \(lane): failing \(oldFailing) -> \(newFailing), seen baseline \(oldBaseline) -> \(newBaseline)\(suffix)"
    SweepLog.model.info("\(line, privacy: .public)")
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
    } else if lastEnded == nil, !isAlive, let at = status?.updatedAt {
      // Finished, stopped, or a runner that died mid-pass: a plan made before it no longer says what is due.
      lastEnded = at
    }
  }

  // MARK: Keeping the catalogue fresh

  /// Decides whether to start the next pass or look at the catalogue. Runs after every read of the sweep's files.
  func scheduleStep(now: Date = .now) {
    guard lastRead != nil else { return }  // not before the first read shows whether a sweep is already running
    let decision = RefreshPolicy.decide(
      keepRefreshing: settings.keepRefreshing, held: pause.isPaused, needsOwner: needsOwner, active: isActive,
      lastEnded: lastEnded, cooldown: Double(settings.cooldownMinutes) * 60, plan: plan, batching: batching,
      lookFailed: lookError != nil, now: now)
    switch decision {
    case .startNow:
      nextStart = nil
      waitReason = nil
      start()
    case .wait(let at, let why):
      nextStart = at
      waitReason = why
    case .look, .idle:
      nextStart = nil
      waitReason = nil
    }
    guard !isActive else { return }
    if decision == .look || refreshCatalogueSoon {
      lookAtCatalogue(now: now, force: true)
    } else if decision == .idle {
      lookAtCatalogue(now: now, force: false)
    }
  }

  /// The batching settings, minus lanes the control file turned off or holds: a pass would not collect those, so
  /// their due boards must not start one.
  var batching: RefreshPolicy.Batching {
    var batching = settings.batching
    let off = Set(laneControls.filter { $0.value.enabled == false || $0.value.paused == true }.keys)
    guard !off.isEmpty else { return batching }
    // Every lane, from the plan or else the last pass. Neither known yet: nothing to filter, so all (the first look
    // writes a plan and the next decision filters).
    guard let lanes = batching.lanes ?? plan.map({ Array($0.lanes.keys) }) ?? status.map({ $0.lanes.map(\.name) })
    else { return batching }
    batching.lanes = lanes.filter { !off.contains($0) }.sorted()
    return batching
  }

  /// How often the catalogue numbers are refreshed by a read-only look when no pass is planned (paused, or Keep
  /// refreshing off).
  static let lookInterval: TimeInterval = RefreshPolicy.planLifetime

  /// One `sweep start --dry-run`: a single list query to Tallo's own API that collects nothing and rewrites the
  /// freshness files and the plan. It touches no job board.
  private func lookAtCatalogue(now: Date, force: Bool) {
    let due = force || freshness.map { now.timeIntervalSince($0.updatedAt) >= Self.lookInterval } ?? true
    // After a failed look, wait longer before the next: the cause (no token, API down) rarely clears in a minute.
    let retryAfter: TimeInterval = lookError == nil ? 60 : 15 * 60
    guard catalogueRun == nil, due, now.timeIntervalSince(lastCatalogueAttempt) >= retryAfter,
      pause.reasons.isDisjoint(with: [.offline, .sleeping, .settling, .lowPowerMode])
    else { return }
    let command: SweepCommand
    switch SweepCommand.make(settings: settings, paths: paths, kind: .dryRun) {
    case .success(let made): command = made
    case .failure(let failure):
      // Without this the popover would say "checking" for ever: the look cannot run, and neither can a pass.
      noteSetupFailure(failure)
      return
    }
    lastCatalogueAttempt = now
    refreshCatalogueSoon = false
    let run = SweepProcess()
    catalogueRun = run
    do {
      try run.start(command, log: paths.dryRunLog, priority: .background) { [weak self] exit in
        Task { await self?.lookFinished(exit) }
      }
    } catch {
      catalogueRun = nil
      lookError = error.localizedDescription
      SweepLog.model.error("Could not look at the catalogue: \(error.localizedDescription, privacy: .public)")
    }
  }

  private func lookFinished(_ exit: SweepProcess.Exit) async {
    defer {
      catalogueRun = nil
      readSoon()
    }
    if exit.status == 0 {
      // A runner from before plan.json exits cleanly without one; planning from nothing would ask again every minute.
      let written: DuePlan?
      do {
        if let data = try SweepFile.readIfPresent(paths.plan) {
          written = try DuePlan.decode(data)
        } else {
          written = nil
        }
      } catch {
        let message = "Could not read plan.json: \(error.localizedDescription)"
        lookError = message
        SweepLog.model.error("\(message, privacy: .public)")
        return
      }
      if let written, written.updatedAt >= lastCatalogueAttempt.addingTimeInterval(-5) {
        lookError = nil
        plan = written
      } else {
        lookError = "The runner did not write plan.json. Update the tallo checkout (git pull) so it plans passes."
        SweepLog.model.error("The runner did not write plan.json")
      }
    } else {
      let tail = await SweepReader.logTail(paths.dryRunLog, lines: 4)
      let message = Self.summary(of: tail, ok: false, status: exit.status)
      lookError = message
      SweepLog.model.error("\(message, privacy: .public)")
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
    let days = Int((freshness.p90Age() ?? 0) / 86_400)
    notifier.post(
      .problem, title: "The catalogue is getting old",
      body: "90% of boards were last completed over \(days) days ago. Tallo hides a board's postings after 14 days.")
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
  private static let settingsSaveErrorPrefix = "Could not save settings"

  // MARK: Pausing

  func handle(_ event: PauseCoordinator.Event) {
    let before = pause
    pause.apply(event)
    guard pause != before else { return }
    defer { readSoon() }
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
    do {
      try control.setPaused(paused)
      writeError = nil
    } catch { noteWriteError("Could not write the control file: \(error.localizedDescription)") }
  }

  private func noteWriteError(_ message: String) {
    writeError = message
    SweepLog.model.error("\(message, privacy: .public)")
  }

  private func noteReadError(_ message: String) {
    if !sweepReadErrors.contains(message) { sweepReadErrors.append(message) }
    SweepLog.model.error("\(message, privacy: .public)")
  }

  private func refreshKeepAwake() {
    let busy = isActive && !pause.isPaused
    keepAwake.set(settings.keepAwake && busy)
    if case .alive = health { reconcileControl() }
  }

  // MARK: Process and notifications

  /// Keeps `app-process.log` bounded while one sweep process can run for days: copytruncate it past 20 MB.
  private func rotateProcessLog(now: Date = .now) {
    lastLogRotation = now
    do {
      if try LogRotation.rotateIfNeeded(paths.processLog) {
        SweepLog.model.info("Rotated app-process.log past 20 MB")
      }
    } catch {
      SweepLog.model.error("Could not rotate the sweep log: \(error.localizedDescription, privacy: .public)")
    }
  }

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
    do {
      try control.set(["lanes", lane, key], to: value)
      writeError = nil
    } catch {
      noteWriteError("Could not write the control file: \(error.localizedDescription)")
    }
    do { laneControls = try control.lanes() }
    catch { noteReadError("Could not read control.json: \(error.localizedDescription)") }
    if launchError == Self.noLanesOn, batching.lanes?.isEmpty != true { launchError = nil }
    readSoon()
  }

  static let noLanesOn = "Every lane is turned off or held. Turn one back on in the lane list to start a pass."

  func setBudget(_ rows: Int) {
    do {
      try control.set(["budget", "maxRowsWritten"], to: rows)
      writeError = nil
    } catch {
      noteWriteError("Could not write the control file: \(error.localizedDescription)")
    }
    do { orderedBudget = try control.maxRowsWritten() }
    catch { noteReadError("Could not read control.json: \(error.localizedDescription)") }
  }

  /// Removes one lane's hand-set tuning from `control.json`; its enabled and paused orders stay.
  func resetLaneTuning(_ lane: String) {
    let keys = laneControls[lane]?.tuningKeys ?? []
    guard removeTuning(lane, keys: keys) else { return }
    reloadLaneControls()
    readSoon()
  }

  /// Removes every lane's hand-set tuning from `control.json`; enabled and paused orders stay.
  func resetAllLaneTuning() {
    let lanes = SweepStatus.Lane.sortedNames(laneControls.filter { $0.value.hasTuning }.keys.map { $0 })
    var changed = false
    for lane in lanes {
      changed = removeTuning(lane, keys: laneControls[lane]?.tuningKeys ?? []) || changed
    }
    guard changed else { return }
    reloadLaneControls()
    readSoon()
  }

  private func removeTuning(_ lane: String, keys: [String]) -> Bool {
    guard !keys.isEmpty else { return false }
    var removed: [String] = []
    for key in keys {
      do {
        try control.remove(["lanes", lane, key])
        removed.append(key)
        writeError = nil
      } catch {
        noteWriteError("Could not write the control file: \(error.localizedDescription)")
      }
    }
    guard !removed.isEmpty else { return false }
    SweepLog.model.info(
      "lane \(lane, privacy: .public): reset tuning \(removed.joined(separator: ", "), privacy: .public)")
    return true
  }

  private func reloadLaneControls() {
    do { laneControls = try control.lanes() }
    catch { noteReadError("Could not read control.json: \(error.localizedDescription)") }
  }

  /// The row budget in force: what the control file orders, else what the running sweep reports.
  var budget: Int? { orderedBudget ?? status.map(\.cost.budget).flatMap { $0 > 0 ? $0 : nil } }

  /// Reads the board list if the runner rewrote it since the last read (it is about 2 MB, so an unchanged one is
  /// not decoded again).
  func loadBoards() async {
    let snapshot = await SweepReader.readBoards(paths, unlessModified: boardsModified)
    boardsModified = snapshot.modified
    if let list = snapshot.boards {
      boards = list
      boardsByID = Dictionary(list.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }
    if let choices = snapshot.choices, choices != self.choices { self.choices = choices }
    if snapshot.readErrors != boardsReadErrors { boardsReadErrors = snapshot.readErrors }
  }

  func togglePin(_ id: String) { change { $0.togglePin(id) } }
  func toggleSkip(_ id: String) { change { $0.toggleSkip(id) } }

  /// Pins or unpins several boards with one write of `boards.json`.
  func setPinned(_ pinned: Bool, _ ids: Set<String>) {
    change { choices in
      for id in ids where choices.pinned.contains(id) != pinned { choices.togglePin(id) }
    }
  }

  /// Skips or stops skipping several boards with one write of `boards.json`.
  func setSkipped(_ skipped: Bool, _ ids: Set<String>) {
    change { choices in
      for id in ids where choices.skipped.contains(id) != skipped { choices.toggleSkip(id) }
    }
  }

  /// The most boards collected by hand at once: each is its own runner process.
  static let maxHandRuns = 5

  /// Boards collected by hand that are still running.
  var handRunsInFlight: Int { boardProcesses.count }

  /// A board completed this recently is not collected again by hand: its host just answered for it, and asking
  /// again so soon only spends requests (and risks the host's patience).
  static let handRunGap: TimeInterval = 60 * 60

  /// When each board collected by hand this session last succeeded.
  private var handCollected: [String: Date] = [:]

  /// True when the board was completed (by a pass or by hand) within `handRunGap`.
  func collectedRecently(_ id: String, now: Date = .now) -> Bool {
    if let at = handCollected[id], now.timeIntervalSince(at) < Self.handRunGap { return true }
    return boardsByID[id]?.age(now: now).map { $0 < Self.handRunGap } ?? false
  }

  private func change(_ edit: (inout BoardChoices) -> Void) {
    var next = choices
    edit(&next)
    do {
      try BoardChoicesFile(url: paths.boards).write(next)
      writeError = nil
      // A skipped board leaves the due set (pins only reorder it).
      if next.skipped != choices.skipped {
        refreshCatalogueSoon = true
        readSoon()
      }
      choices = next
    } catch {
      noteWriteError("Could not save boards.json: \(error.localizedDescription)")
    }
  }

  /// `tallo sync --source <id>` as a child process: collects that one board now, whatever its age.
  func runBoard(_ id: String) {
    guard boardRuns[id] != .running, !collectedRecently(id), boardProcesses.count < Self.maxHandRuns else { return }
    switch SweepCommand.make(settings: settings, paths: paths, kind: .board(id)) {
    case .failure(let failure):
      boardRuns[id] = .finished(ok: false, detail: failure.problems.first?.message ?? "Could not start.")
    case .success(let command):
      let log = paths.boardLog(id)
      if FileManager.default.fileExists(atPath: log.path) {
        do { try FileManager.default.removeItem(at: log) }
        catch {
          let message = "Could not clear the board's log: \(error.localizedDescription)"
          boardRuns[id] = .finished(ok: false, detail: message)
          SweepLog.model.error("\(message, privacy: .public)")
          return
        }
      }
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
        SweepLog.model.error(
          "Could not launch collection of \(id, privacy: .public): \(error.localizedDescription, privacy: .public)")
      }
    }
  }

  private func boardFinished(_ id: String, exit: SweepProcess.Exit, log: URL) async {
    let tail = await SweepReader.logTail(log, lines: 4)
    boardProcesses[id] = nil
    let ok = exit.status == 0
    boardRuns[id] = .finished(ok: ok, detail: Self.summary(of: tail, ok: ok, status: exit.status))
    if ok {
      handCollected[id] = .now
      refreshCatalogueSoon = true
      readSoon()
    }
  }

  /// The runner logs JSON lines; the last message says what happened.
  static func summary(of tail: String, ok: Bool, status: Int32) -> String {
    let messages = tail.split(separator: "\n").compactMap { line -> String? in
      guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else {
        // Runner output is not always JSON; a plain line is the message itself.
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
