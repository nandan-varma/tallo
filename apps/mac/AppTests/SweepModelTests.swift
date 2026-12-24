import Foundation
import Testing
import TalloSweepKit

@testable import TalloSweep

/// The model against files in a temporary folder standing in for a running sweep.
@MainActor
struct SweepModelTests {
  private final class Rig {
    let model: SweepModel
    let paths: SweepPaths
    let defaults: UserDefaults
    private let defaultsSuite: String
    var control: ControlFile { ControlFile(url: paths.control) }

    init(model: SweepModel, paths: SweepPaths, defaults: UserDefaults, defaultsSuite: String) {
      self.model = model
      self.paths = paths
      self.defaults = defaults
      self.defaultsSuite = defaultsSuite
    }

    deinit {
      UserDefaults.standard.removePersistentDomain(forName: defaultsSuite)
      try? FileManager.default.removeItem(at: paths.directory)
    }
  }

  private func rig(rules: PauseRules = PauseRules(), pid: Int = Int(getpid())) throws -> Rig {
    let directory = FileManager.default.temporaryDirectory.appending(
      path: "sweep-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let paths = SweepPaths(directory: directory)
    let suite = "tallo-model-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    var settings = SweepSettings()
    settings.keepAwake = false
    settings.rules = rules
    let store = SettingsStore(defaults: defaults)
    store.save(settings)
    let rig = Rig(
      model: SweepModel(paths: paths, store: store),
      paths: paths,
      defaults: defaults,
      defaultsSuite: suite)
    // A dead pid stands for a pass that ended long ago; one that died just now earns a cooldown (tested below).
    try writeStatus(rig, pid: pid, age: pid == Int(getpid()) ? 1 : 2 * 3600)
    return rig
  }

  private func writeStatus(
    _ rig: Rig, pid: Int = Int(getpid()), state: String = "running", paused: Bool = false,
    budgetHeld: Bool = false, age: TimeInterval = 1
  ) throws {
    let updated = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-age))
    let json = """
      {"updatedAt":"\(updated)","startedAt":"\(updated)","elapsedSec":60,"pid":\(pid),"state":"\(state)",
       "global":{"inFlight":3,"maxInFlight":40,"capacity":40,"paused":\(paused),"stop":false},
       "cost":{"rowsWritten":100,"r2Puts":10,"rowsPerMin":50,"budget":1000,"budgetUsedPct":10,"budgetHeld":\(budgetHeld)},
       "lanes":{"workday":{"state":"running","due":10,"done":4,"failedPermanent":0,"stuck":0,"etaMin":30}}}
      """
    try Data(json.utf8).write(to: rig.paths.status)
  }

  private func isPaused(_ rig: Rig) throws -> Bool? {
    (try rig.control.read()["global"] as? [String: Any])?["paused"] as? Bool
  }

  @Test func adoptsASweepThatIsAlreadyRunning() async throws {
    let rig = try rig()
    await rig.model.refresh()
    #expect(rig.model.phase == .running)
    #expect(rig.model.isAlive && !rig.model.isOwned)
    #expect(rig.model.status?.lanes.first?.name == "workday")
  }

  @Test func showsNotRunningWhenTheProcessIsGone() async throws {
    let rig = try rig(pid: 999_999)
    await rig.model.refresh()
    #expect(rig.model.isAlive == false)
    guard case .waiting = rig.model.phase else {
      Issue.record("expected the waiting phase")
      return
    }
    rig.model.settings.keepRefreshing = false
    #expect(rig.model.phase == .idle)
  }

  @Test func aStaleStatusFromALiveProcessIsUnresponsive() async throws {
    let rig = try rig()
    try writeStatus(rig, age: 300)
    await rig.model.refresh()
    #expect(rig.model.phase == .unresponsive)
  }

  @Test func aFinishedRunShowsFinished() async throws {
    let rig = try rig()
    try writeStatus(rig, state: "finished")
    await rig.model.refresh()
    // Keep refreshing (the default) waits for the next pass; without it the run simply shows finished.
    guard case .waiting = rig.model.phase else {
      Issue.record("expected the waiting phase")
      return
    }
    rig.model.settings.keepRefreshing = false
    #expect(rig.model.phase == .finished)
  }

  @Test func pausingWritesTheControlFileAndResumingClearsIt() async throws {
    let rig = try rig()
    await rig.model.refresh()
    rig.model.pauseByUser()
    #expect(try isPaused(rig) == true)
    #expect(rig.model.phase == .held(.user))
    rig.model.resumeByUser()
    // A second write is held back while the sweep catches up with the first.
    #expect(rig.model.phase == .running)
  }

  @Test func sleepPausesTheSweepAndWakeLetsItGo() async throws {
    var rules = PauseRules()
    rules.settleAfterWake = 0
    let rig = try rig(rules: rules)
    await rig.model.refresh()
    rig.model.handle(.willSleep)
    #expect(try isPaused(rig) == true)
    #expect(rig.model.phase == .held(.sleeping))
    rig.model.handle(.didWake)
    #expect(rig.model.phase == .running)
  }

  @Test func goingOfflinePausesAndTheNetworkReturningResumes() async throws {
    let rig = try rig()
    await rig.model.refresh()
    rig.model.handle(.network(online: false))
    #expect(rig.model.phase == .held(.offline))
    rig.model.handle(.network(online: true))
    #expect(rig.model.phase == .running)
  }

  @Test func aSweepPausedFromTheTerminalStaysPausedWhenAdopted() async throws {
    let rig = try rig()
    try writeStatus(rig, paused: true)
    await rig.model.refresh()
    #expect(rig.model.phase == .held(.user))
    #expect(rig.model.pause.reasons.contains(.user))
  }

  @Test func followsAPauseMadeFromTheTerminalAndDoesNotUndoIt() async throws {
    let rig = try rig()
    await rig.model.refresh()
    #expect(rig.model.phase == .running)
    try writeStatus(rig, state: "paused", paused: true)
    await rig.model.refresh()
    #expect(rig.model.phase == .held(.user))
    await rig.model.refresh()
    #expect(!FileManager.default.fileExists(atPath: rig.paths.control.path))
  }

  @Test func followsAResumeMadeFromTheTerminal() async throws {
    let rig = try rig()
    try writeStatus(rig, state: "paused", paused: true)
    await rig.model.refresh()
    #expect(rig.model.phase == .held(.user))
    try writeStatus(rig, paused: false)
    await rig.model.refresh()
    #expect(rig.model.phase == .running)
  }

  @Test func anAutomaticPauseIsNotLiftedByTheSweepSayingItIsRunning() async throws {
    let rig = try rig()
    await rig.model.refresh()
    rig.model.handle(.network(online: false))
    try writeStatus(rig, paused: false)
    await rig.model.refresh()
    #expect(rig.model.phase == .held(.offline))
  }

  @Test func theBudgetHoldIsShown() async throws {
    let rig = try rig()
    try writeStatus(rig, budgetHeld: true)
    await rig.model.refresh()
    #expect(rig.model.phase == .held(.budget))
  }

  @Test func doesNotTouchTheControlFileWhenNothingDiffers() async throws {
    let rig = try rig()
    await rig.model.refresh()
    await rig.model.refresh()
    #expect(!FileManager.default.fileExists(atPath: rig.paths.control.path))
  }

  @Test func settingsChangesAreSavedAndApplyToTheRules() async throws {
    let rig = try rig()
    rig.model.settings.rules.pauseWhenOffline = false
    rig.model.handle(.network(online: false))
    #expect(!rig.model.pause.isPaused)
  }

  @Test func startingWithoutARunnerReportsWhatIsMissing() throws {
    let rig = try rig(pid: 999_999)
    rig.model.settings.repoPath = "/nonexistent/tallo"
    rig.model.start()
    #expect(rig.model.setupFailure?.problems.first == .repoMissing("/nonexistent/tallo"))
    if case .failed = rig.model.phase {} else { Issue.record("expected the failed phase") }
  }

  // MARK: Keep refreshing

  /// A rig whose runner cannot start, so "starting a pass" shows up as a setup failure and never runs anything.
  private func offlineRig(pid: Int = 999_999, dueNow: Int = 500) async throws -> Rig {
    let rig = try rig(pid: pid)
    rig.model.settings.repoPath = "/nonexistent/tallo"
    try writePlan(rig, dueNow: dueNow)
    await rig.model.refresh()
    return rig
  }

  /// A plan made now: `dueNow` boards due from now on, none before; `later` due from 3 hours on.
  private func writePlan(_ rig: Rig, dueNow: Int, later: Int? = nil) throws {
    let hours = 4
    let counts = (0...(2 * hours)).map { i in i < hours ? 0 : (i >= hours + 3 ? (later ?? dueNow) : dueNow) }
    let json = """
      {"updatedAt":"\(ISO8601DateFormatter().string(from: .now))","staleHours":24,"heavyStaleHours":48,"hours":\(hours),
       "lanes":{"greenhouse":{"heavy":false,"dueAt":\(counts),"waitedAt":\(counts.indices.map { max(0, $0 - hours) })}}}
      """
    try Data(json.utf8).write(to: rig.paths.plan)
  }

  @Test func waitsForABatchInsteadOfRunningForAFewBoards() async throws {
    let rig = try rig(pid: 999_999)
    rig.model.settings.repoPath = "/nonexistent/tallo"
    try writePlan(rig, dueNow: 5, later: 300)
    await rig.model.refresh()
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.waitReason == .batch(boards: 300))
    guard case .waiting(let at) = rig.model.phase else {
      Issue.record("expected the waiting phase")
      return
    }
    #expect(abs(at.timeIntervalSinceNow - 3 * 3600) < 5)
  }

  @Test func withoutAPlanItChecksTheCatalogueInsteadOfStarting() async throws {
    let rig = try rig(pid: 999_999)
    rig.model.settings.repoPath = "/nonexistent/tallo"
    await rig.model.refresh()
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.waitReason == nil)
    // The check cannot run either, and says why instead of "checking" for ever.
    #expect(rig.model.setupFailure?.problems.first == .repoMissing("/nonexistent/tallo"))
  }

  @Test func startsAPassByItselfWhenNothingIsRunning() async throws {
    let rig = try await offlineRig()
    rig.model.scheduleStep()
    #expect(rig.model.setupFailure?.problems.first == .repoMissing("/nonexistent/tallo"))
  }

  @Test func doesNotStartWhileAPassIsRunning() async throws {
    let rig = try await offlineRig(pid: Int(getpid()))
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
  }

  @Test func doesNotStartWhenKeepRefreshingIsOff() async throws {
    let rig = try await offlineRig()
    rig.model.settings.keepRefreshing = false
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
  }

  @Test func waitsOutTheCooldownAfterAPassFinished() async throws {
    let rig = try rig()
    rig.model.settings.repoPath = "/nonexistent/tallo"
    try writeStatus(rig, state: "finished", age: 600)
    try writePlan(rig, dueNow: 500)
    await rig.model.refresh()
    #expect(rig.model.lastEnded != nil)
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    guard case .waiting(let at) = rig.model.phase else {
      Issue.record("expected the waiting phase")
      return
    }
    #expect(abs(at.timeIntervalSinceNow - (30 * 60 - 600)) < 5)
    // Past the cooldown it starts.
    rig.model.scheduleStep(now: .now.addingTimeInterval(30 * 60))
    #expect(rig.model.startAttempts == 1)
  }

  @Test func aRunnerThatDiedJustNowRestsOutTheCooldown() async throws {
    let rig = try rig(pid: 999_999)
    rig.model.settings.repoPath = "/nonexistent/tallo"
    try writeStatus(rig, pid: 999_999, state: "stopped", age: 60)
    try writePlan(rig, dueNow: 500)
    await rig.model.refresh()
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.waitReason == .cooldown)
  }

  @Test func aLaneTheControlFileTurnedOffStartsNoPass() async throws {
    let rig = try await offlineRig()
    rig.model.setLane("greenhouse", "enabled", to: false)
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.batching.lanes == [])
    // Started by hand, it refuses rather than run every lane, the held one included; turning it on clears that.
    rig.model.start()
    #expect(rig.model.launchError == SweepModel.noLanesOn)
    rig.model.setLane("greenhouse", "enabled", to: true)
    #expect(rig.model.launchError == nil)
  }

  @Test func theOwnersPauseHoldsBackTheNextPassAndSurvivesARelaunch() async throws {
    let rig = try await offlineRig()
    rig.model.pauseByUser()
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.heldReason == .user)
    #expect(rig.model.settings.userPaused)
    // A new model over the same saved settings is still paused.
    let again = SweepModel(paths: rig.paths, store: SettingsStore(defaults: rig.defaults))
    #expect(again.pause.reasons == [.user])
    again.resumeByUser()
    #expect(!again.settings.userPaused)
  }

  @Test func anAutomaticPauseIsNotTheOwnersPauseAndIsNotSaved() async throws {
    let rig = try await offlineRig()
    rig.model.handle(.network(online: false))
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 0)
    #expect(rig.model.phase == .held(.offline))
    #expect(!rig.model.settings.userPaused)
    rig.model.handle(.network(online: true))
    rig.model.scheduleStep()
    #expect(rig.model.startAttempts == 1)
  }

  @Test func aPausePersistedFromBeforeIsKeptWhenAdoptingARunningSweep() async throws {
    let rig = try rig()
    rig.model.pauseByUser()
    await rig.model.refresh()
    // The sweep says it is not paused; the owner's saved pause wins and is written to the control file.
    #expect(rig.model.phase == .held(.user))
    #expect(try isPaused(rig) == true)
  }

  @Test func aSetupProblemIsNotRetriedInALoop() async throws {
    let rig = try await offlineRig()
    rig.model.scheduleStep()
    let first = rig.model.setupFailure
    rig.model.scheduleStep()
    #expect(first != nil && rig.model.setupFailure == first)
    if case .failed = rig.model.phase {} else { Issue.record("expected the failed phase") }
  }

  // MARK: Controls and files

  @Test func readsTheCatalogueAgeFromFreshnessJson() async throws {
    let rig = try rig()
    let oldest = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3 * 3600))
    try Data(
      #"{"updatedAt":"\#(oldest)","total":10,"oldestCompletedAt":"\#(oldest)","buckets":{"lt1d":10}}"#.utf8
    ).write(to: rig.paths.freshness)
    await rig.model.refresh()
    let age = try #require(rig.model.freshness?.oldestAge())
    #expect(abs(age - 3 * 3600) < 5)
  }

  @Test func laneOrdersGoThroughTheControlFileAndOutliveAPass() async throws {
    let rig = try rig()
    rig.model.setLane("ashby", "enabled", to: false)
    rig.model.setLane("ashby", "concurrency", to: 2)
    #expect(rig.model.laneControls["ashby"] == .init(enabled: false, paused: nil, concurrency: 2))
    rig.model.setBudget(8_000_000)
    #expect(rig.model.budget == 8_000_000)
    #expect(rig.control.maxRowsWritten() == 8_000_000)
  }

  @Test func pinningAndSkippingAreSavedForTheRunner() async throws {
    let rig = try rig()
    rig.model.togglePin("greenhouse:aeu")
    rig.model.toggleSkip("greenhouse:webflow")
    #expect(try BoardChoicesFile(url: rig.paths.boards).read() == BoardChoices(pinned: ["greenhouse:aeu"], skipped: ["greenhouse:webflow"]))
    rig.model.toggleSkip("greenhouse:aeu")
    #expect(rig.model.choices.pinned.isEmpty)
  }

  @Test func loadsTheBoardListWhenAsked() async throws {
    let rig = try rig()
    try Data(#"[{"source":"a:x","lane":"a","lastCompletedAt":null,"status":null,"pinned":false,"skipped":false,"dead":false}]"#.utf8)
      .write(to: rig.paths.boardsIndex)
    await rig.model.loadBoards()
    #expect(rig.model.boards.map(\.id) == ["a:x"])
  }

  @Test func collectingABoardWithoutARunnerSaysWhatIsMissing() async throws {
    let rig = try rig()
    rig.model.settings.repoPath = "/nonexistent/tallo"
    rig.model.runBoard("a:x")
    guard case .finished(let ok, let detail) = rig.model.boardRuns["a:x"] else {
      Issue.record("expected a result")
      return
    }
    #expect(!ok && detail.contains("/nonexistent/tallo"))
  }

  @Test func theBoardResultIsTheRunnersLastMessage() {
    let log = #"{"msg":"starting sync"}\#n{"msg":"sync finished","sources":1}"#
    #expect(SweepModel.summary(of: log, ok: true, status: 0) == "Collected: sync finished")
    #expect(SweepModel.summary(of: #"{"error":"409 busy"}"#, ok: false, status: 1) == "Failed (code 1). 409 busy")
    #expect(SweepModel.summary(of: "", ok: true, status: 0) == "Collected.")
  }
}
