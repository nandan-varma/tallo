import Foundation
import Testing

@testable import TalloSweepKit

struct EventLogTests {
  private func log(_ lines: [String]) throws -> (EventLog, URL) {
    let url = FileManager.default.temporaryDirectory.appending(path: "events-\(UUID().uuidString).jsonl")
    try Data((lines.joined(separator: "\n") + "\n").utf8).write(to: url)
    return (EventLog(url: url), url)
  }

  private func line(_ n: Int, level: String = "info") -> String {
    #"{"t":"2026-11-27T06:\#(String(format: "%02d", n)):00.000Z","level":"\#(level)","message":"event \#(n)"}"#
  }

  @Test func returnsTheLastEventsOldestFirst() throws {
    let (events, url) = try log((0..<20).map { line($0) })
    defer { try? FileManager.default.removeItem(at: url) }
    let recent = try events.recent(limit: 5).events
    #expect(recent.map(\.message) == ["event 15", "event 16", "event 17", "event 18", "event 19"])
  }

  @Test func skipsLinesThatDoNotParseAndCountsThem() throws {
    let (events, url) = try log(
      [line(1), "not json", line(2, level: "warn"), #"{"t":"bad","message":"x"}"#,
       #"{"t":"2026-11-27T06:03:00.000Z","level":"loud","message":"x"}"#])
    defer { try? FileManager.default.removeItem(at: url) }
    let page = try events.recent()
    #expect(page.events.map(\.message) == ["event 1", "event 2"])
    #expect(page.events.last?.level == .warn)
    #expect(page.skippedLines == 3)
  }

  @Test func aMissingFileIsEmpty() throws {
    let page = try EventLog(url: URL(fileURLWithPath: "/nonexistent/events.jsonl")).recent()
    #expect(page.events.isEmpty && page.skippedLines == 0)
  }

  @Test func anUnreadableFileThrowsInsteadOfLookingEmpty() throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: "events-dir-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(throws: (any Error).self) { try EventLog(url: directory).recent() }
  }

  @Test func readsOnlyTheEndOfALargeFile() throws {
    let filler = (0..<6000).map { _ in line(1) }
    let (events, url) = try log(filler + [line(42)])
    defer { try? FileManager.default.removeItem(at: url) }
    let page = try events.recent(limit: 3, tailBytes: 4096)
    #expect(page.events.last?.message == "event 42")
    #expect(page.events.count == 3)
    #expect(page.skippedLines == 0)
  }
}

struct SweepHealthTests {
  private let now = Date(timeIntervalSince1970: 2_000_000)

  private func status(_ state: RunState, pid: Int = 10, age: TimeInterval = 5) -> SweepStatus {
    SweepStatus(updatedAt: now.addingTimeInterval(-age), pid: pid, state: state)
  }

  @Test func noStatusMeansNotRunning() {
    #expect(SweepHealth.evaluate(status: nil, now: now, isAlive: { _ in true }) == .notRunning)
  }

  @Test func aLiveProcessThatKeepsReportingIsAlive() {
    #expect(SweepHealth.evaluate(status: status(.running), now: now, isAlive: { _ in true }) == .alive)
  }

  @Test func aDeadProcessIsNotRunningEvenIfTheFileSaysRunning() {
    #expect(SweepHealth.evaluate(status: status(.running), now: now, isAlive: { _ in false }) == .notRunning)
  }

  @Test func aLiveProcessWithAStaleFileIsUnresponsive() {
    let result = SweepHealth.evaluate(status: status(.running, age: 120), now: now, isAlive: { _ in true })
    #expect(result == .unresponsive(since: now.addingTimeInterval(-120)))
  }

  @Test func silenceAcrossASleepIsNotUnresponsive() {
    // Written 10 hours ago, just before the Mac slept; the Mac woke 5 seconds ago.
    let result = SweepHealth.evaluate(
      status: status(.running, age: 36_000), now: now, awakeSince: now.addingTimeInterval(-5), isAlive: { _ in true })
    #expect(result == .alive)
  }

  @Test func silenceLongAfterAWakeIsUnresponsive() {
    let result = SweepHealth.evaluate(
      status: status(.running, age: 36_000), now: now, awakeSince: now.addingTimeInterval(-120), isAlive: { _ in true })
    #expect(result == .unresponsive(since: now.addingTimeInterval(-36_000)))
  }

  @Test func aFinishedRunKeepsItsEndState() {
    #expect(SweepHealth.evaluate(status: status(.finished), now: now, isAlive: { _ in false }) == .ended(.finished))
    #expect(SweepHealth.evaluate(status: status(.stopped), now: now, isAlive: { _ in false }) == .ended(.stopped))
  }

  @Test func thisProcessIsAlive() {
    #expect(ProcessLiveness.isAlive(Int(getpid())))
    #expect(!ProcessLiveness.isAlive(0))
  }
}

struct SweepCommandTests {
  private let paths = SweepPaths(directory: URL(fileURLWithPath: "/tmp/sweep", isDirectory: true))

  private func make(
    _ settings: SweepSettings = SweepSettings(), have: Set<String>, env: [String: String] = ["PATH": "/usr/bin:/bin"]
  ) -> Result<SweepCommand, SetupFailure> {
    SweepCommand.make(
      settings: settings, paths: paths, environment: env, fileExists: { have.contains($0) },
      isExecutable: { have.contains($0) })
  }

  private var good: Set<String> {
    let repo = NSString(string: "~/dev/tallo").expandingTildeInPath
    return [repo, repo + "/apps/runner/src/cli.ts", repo + "/apps/runner/.env", "/opt/homebrew/bin/node"]
  }

  @Test func buildsTheCommandTheRunnerExpects() throws {
    let command = try make(have: good).get()
    #expect(command.executable.path == "/opt/homebrew/bin/node")
    #expect(command.workingDirectory.path.hasSuffix("/dev/tallo/apps/runner"))
    #expect(
      command.arguments == [
        "--max-http-header-size=65536", "src/cli.ts", "sweep", "start", "--stale-hours", "24",
        "--heavy-stale-hours", "24", "--dir", "/tmp/sweep", "--no-caffeinate",
      ])
    #expect(command.environment["TALLO_SWEEP_DIR"] == "/tmp/sweep")
  }

  @Test func aDryRunLooksAtEveryLaneAndNeverKeepsTheMacAwake() throws {
    var settings = SweepSettings()
    settings.lanes = ["ashby"]
    let command = try SweepCommand.make(
      settings: settings, paths: SweepPaths(directory: URL(fileURLWithPath: "/tmp/sweep")), kind: .dryRun,
      environment: [:], fileExists: { good.contains($0) }, isExecutable: { good.contains($0) }
    ).get()
    #expect(
      command.arguments == [
        "--max-http-header-size=65536", "src/cli.ts", "sweep", "start", "--stale-hours", "24",
        "--heavy-stale-hours", "24", "--dir", "/tmp/sweep", "--dry-run",
      ])
  }

  @Test func oneBoardIsCollectedWithSyncAndItsSource() throws {
    let command = try SweepCommand.make(
      settings: SweepSettings(), paths: SweepPaths(directory: URL(fileURLWithPath: "/tmp/sweep")),
      kind: .board("greenhouse:stripe"), environment: [:], fileExists: { good.contains($0) },
      isExecutable: { good.contains($0) }
    ).get()
    #expect(command.arguments == ["--max-http-header-size=65536", "src/cli.ts", "sync", "--source", "greenhouse:stripe"])
  }

  @Test func lanesAndStaleHoursFollowTheSettings() throws {
    var settings = SweepSettings()
    settings.lanes = ["workday", "oracle-icims"]
    settings.staleHours = 6
    let command = try make(settings, have: good).get()
    #expect(command.arguments.suffix(2) == ["workday", "oracle-icims"])
    #expect(command.arguments.contains("6"))
  }

  @Test func putsNodesFolderAndHomebrewFirstOnThePath() throws {
    let command = try make(have: good, env: ["PATH": "/usr/bin:/opt/homebrew/bin"]).get()
    let parts = command.environment["PATH"]?.split(separator: ":").map(String.init) ?? []
    #expect(parts.first == "/opt/homebrew/bin")
    #expect(parts.filter { $0 == "/opt/homebrew/bin" }.count == 1)
    #expect(parts.contains("/usr/bin"))
  }

  @Test func reportsEverythingMissingAtOnce() {
    guard case .failure(let failure) = make(have: []) else {
      Issue.record("expected a failure")
      return
    }
    #expect(failure.problems.contains(.nodeMissing))
    #expect(failure.problems.count == 2)
  }

  @Test func saysWhichPartIsMissing() {
    let repo = NSString(string: "~/dev/tallo").expandingTildeInPath
    guard case .failure(let noEnv) = make(have: [repo, repo + "/apps/runner/src/cli.ts", "/opt/homebrew/bin/node"])
    else {
      Issue.record("expected a failure")
      return
    }
    #expect(noEnv.problems == [.credentialsMissing(repo + "/apps/runner/.env")])
  }

  @Test func aChosenNodeBeatsTheDefaults() throws {
    var settings = SweepSettings()
    settings.nodePath = "/custom/node"
    let command = try make(settings, have: good.union(["/custom/node"])).get()
    #expect(command.executable.path == "/custom/node")
  }
}

struct SweepSettingsTests {
  @Test func anOldSavedValueMissingNewKeysStillLoads() throws {
    let saved = #"{"repoPath":"/x","staleHours":6}"#
    let settings = try JSONDecoder().decode(SweepSettings.self, from: Data(saved.utf8))
    #expect(settings.repoPath == "/x")
    #expect(settings.staleHours == 6)
    #expect(settings.keepAwake)
    #expect(settings.rules.settleAfterWake == 10)
    #expect(settings.notifications.finished)
    #expect(settings.notifications.stale)
    #expect(settings.keepRefreshing && settings.cooldownMinutes == 30 && !settings.userPaused)
  }

  @Test func theOldStartOnLaunchKeyIsIgnored() throws {
    let saved = #"{"startOnLaunch":true,"userPaused":true}"#
    let settings = try JSONDecoder().decode(SweepSettings.self, from: Data(saved.utf8))
    #expect(settings.userPaused)
  }

  @Test func heavyRefreshDefaultsToOneDayAndMovesTheOld48Once() throws {
    #expect(SweepSettings().heavyStaleHours == 24)
    #expect(SweepSettings().settingsVersion == SweepSettings.currentVersion)
    #expect(SweepSettings().seenFailing.isEmpty)

    // Saved before the daily schedule (no version): the old default 48 moves to 24, other fields stay.
    let old = try JSONDecoder().decode(
      SweepSettings.self, from: Data(#"{"heavyStaleHours":48,"staleHours":12,"repoPath":"/x"}"#.utf8))
    #expect(old.heavyStaleHours == 24)
    #expect(old.staleHours == 12 && old.repoPath == "/x")
    #expect(old.settingsVersion == SweepSettings.currentVersion)

    // A custom heavy value is not touched, including 48 saved by the current version.
    let custom = try JSONDecoder().decode(SweepSettings.self, from: Data(#"{"heavyStaleHours":72}"#.utf8))
    #expect(custom.heavyStaleHours == 72)
    let chosen = try JSONDecoder().decode(
      SweepSettings.self, from: Data(#"{"settingsVersion":2,"heavyStaleHours":48}"#.utf8))
    #expect(chosen.heavyStaleHours == 48)
  }

  @Test func oldSaved48MigratesOnceThroughTheStore() throws {
    let suite = "tallo-test-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = SettingsStore(defaults: defaults)
    defaults.set(Data(#"{"heavyStaleHours":48}"#.utf8), forKey: "tallo.sweep.settings.v1")
    var settings = try store.load()
    #expect(settings.heavyStaleHours == 24)
    // After the migration, saving 48 on purpose keeps it on the next launch.
    settings.heavyStaleHours = 48
    try store.save(settings)
    #expect(try store.load().heavyStaleHours == 48)
  }

  @Test func seenFailingDecodesLeniently() throws {
    let none = try JSONDecoder().decode(SweepSettings.self, from: Data(#"{"repoPath":"/x"}"#.utf8))
    #expect(none.seenFailing.isEmpty)
    let some = try JSONDecoder().decode(
      SweepSettings.self, from: Data(#"{"seenFailing":{"workday":41,"oracle-icims":4}}"#.utf8))
    #expect(some.seenFailing == ["workday": 41, "oracle-icims": 4])
  }

  @Test func roundTripsThroughTheStore() throws {
    let suite = "tallo-test-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let store = SettingsStore(defaults: defaults)
    #expect(try store.load() == SweepSettings())
    var settings = SweepSettings()
    settings.lanes = ["ashby"]
    settings.rules.pauseOnLowBattery = true
    try store.save(settings)
    #expect(try store.load() == settings)
  }

  @Test func corruptSavedSettingsThrowInsteadOfUsingDefaults() throws {
    let suite = "tallo-test-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    defaults.set(Data("{nope".utf8), forKey: "tallo.sweep.settings.v1")
    let store = SettingsStore(defaults: defaults)
    #expect(throws: (any Error).self) { try store.load() }
  }

  @Test func settingsThatCannotBeEncodedThrow() {
    var settings = SweepSettings()
    settings.rules.settleAfterWake = .nan
    let suite = "tallo-test-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    #expect(throws: (any Error).self) { try SettingsStore(defaults: defaults).save(settings) }
  }
}
