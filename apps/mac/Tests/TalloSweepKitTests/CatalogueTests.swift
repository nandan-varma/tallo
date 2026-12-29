import Foundation
import Testing

@testable import TalloSweepKit

private func fixture(_ name: String) throws -> Data {
  let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
  return try Data(contentsOf: url)
}

struct FreshnessTests {
  @Test func todayIsTheShareOfBoardsCompletedInTheLastDay() {
    let buckets = Freshness.Buckets(lt1d: 60, d1to3: 20, d3to7: 10, d14plus: 5, never: 5)
    #expect(buckets.count == 100)
    #expect(buckets.todayFraction == 0.6)
    #expect(Freshness.Buckets().todayFraction == nil)
  }

  @Test func decodesWhatTheRunnerWrote() throws {
    let f = try Freshness.decode(fixture("freshness"))
    #expect(f.total > 10_000)
    #expect(f.buckets.d10to14 == 15 && f.buckets.never == 57)
    #expect(f.dueNow > 0 && f.staleHours == 20)
    #expect(f.skipped == 1 && f.dead == 3 && f.unlaned == 21)
    #expect(f.lanes["workday"]?.total == 549)
    #expect(f.medianCompletedAt != nil)
  }

  @Test func theOldestBoardSaysHowLongAgoTheWholeCatalogueWasCompleted() throws {
    let f = try Freshness.decode(fixture("freshness"))
    let oldest = try #require(f.oldestCompletedAt)
    #expect(abs((f.oldestAge(now: oldest.addingTimeInterval(3 * 3600)) ?? 0) - 3 * 3600) < 0.01)
    #expect(f.oldestAge(now: oldest.addingTimeInterval(-5)) == 0)
  }

  @Test func ageCrossesTheWarningLineAtTenDays() throws {
    let f = try Freshness.decode(fixture("freshness"))
    let oldest = try #require(f.oldestCompletedAt)
    #expect(!f.isOverdue(now: oldest.addingTimeInterval(10 * 86_400 - 1)))
    #expect(f.isOverdue(now: oldest.addingTimeInterval(10 * 86_400)))
  }

  @Test func noCompletedBoardMeansNoAge() throws {
    let json = #"{"updatedAt":"2026-11-29T00:00:00.000Z","total":2,"oldestCompletedAt":null,"buckets":{"never":2}}"#
    let f = try Freshness.decode(Data(json.utf8))
    #expect(f.oldestAge() == nil && f.medianAge() == nil && !f.isOverdue())
    #expect(f.buckets.never == 2 && f.buckets.tenDaysOrOlder == 0)
  }
}

struct BoardIndexTests {
  @Test func decodesTheBoardsWithTheirChoices() throws {
    let boards = try BoardEntry.decodeList(fixture("boards-index"))
    let aeu = try #require(boards.first { $0.source == "greenhouse:aeu" })
    #expect(aeu.pinned && !aeu.skipped && aeu.lane == "greenhouse")
    #expect(aeu.name == "aeu" && aeu.platform == "greenhouse")
    #expect(boards.first { $0.source == "greenhouse:webflow" }?.skipped == true)
    #expect(boards.contains { $0.lane == nil })
  }

  @Test func ageIsFromTheLastCompletedTime() {
    let at = Date(timeIntervalSince1970: 1000)
    let board = BoardEntry(source: "a:b", lastCompletedAt: at)
    #expect(board.age(now: at.addingTimeInterval(60)) == 60)
    #expect(BoardEntry(source: "a:c").age() == nil)
  }

  @Test func aMalformedIndexIsAnErrorNotAnEmptyList() {
    #expect(throws: (any Error).self) { try BoardEntry.decodeList(Data("{nope".utf8)) }
  }
}

struct SweepFileTests {
  @Test func readsAnExistingFileAndTreatsAMissingOneAsAbsent() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "sweep-file-\(UUID().uuidString)")
    #expect(try SweepFile.readIfPresent(url) == nil)
    try Data("content".utf8).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(try SweepFile.readIfPresent(url) == Data("content".utf8))
  }

  @Test func aDirectoryInPlaceOfAFileThrows() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "unreadable-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(throws: (any Error).self) { _ = try SweepFile.readIfPresent(url) }
  }
}

struct BoardChoicesTests {
  private func file() -> BoardChoicesFile {
    BoardChoicesFile(url: FileManager.default.temporaryDirectory.appending(path: "boards-\(UUID().uuidString).json"))
  }

  @Test func aBoardIsPinnedOrSkippedNeverBoth() {
    var choices = BoardChoices()
    choices.togglePin("a:x")
    choices.toggleSkip("a:x")
    #expect(choices.pinned.isEmpty && choices.skipped == ["a:x"])
    choices.togglePin("a:x")
    #expect(choices.pinned == ["a:x"] && choices.skipped.isEmpty)
    choices.togglePin("a:x")
    #expect(choices == BoardChoices())
  }

  @Test func roundTripsInTheShapeTheRunnerReads() throws {
    let file = file()
    try file.write(BoardChoices(pinned: ["b:2", "a:1"], skipped: ["c:3"]))
    let text = try String(contentsOf: file.url, encoding: .utf8)
    #expect(text.contains(#""pinned" : ["#) && text.contains(#""a:1""#))
    #expect(try file.read() == BoardChoices(pinned: ["a:1", "b:2"], skipped: ["c:3"]))
  }

  @Test func aMissingFileIsEmptyAndABrokenOneIsNotOverwritten() throws {
    let file = file()
    #expect(try file.read() == BoardChoices())
    try Data("{nope".utf8).write(to: file.url)
    #expect(throws: (any Error).self) { try file.read() }
  }

  @Test func anUnreadableChoicesFileThrowsInsteadOfReadingAsEmpty() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "boards-dir-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: url) }
    #expect(throws: (any Error).self) { try BoardChoicesFile(url: url).read() }
  }
}

struct PassTests {
  private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
  private func line(_ due: Int, secs: Int, reason: String = "finished") -> String {
    let f = ISO8601DateFormatter()
    return
      #"{"startedAt":"\#(f.string(from: t0))","endedAt":"\#(f.string(from: t0.addingTimeInterval(Double(secs))))","reason":"\#(reason)","due":\#(due),"done":\#(due),"failed":0,"stuck":0,"rowsWritten":5}"#
  }

  @Test func theLastFinishedPassIgnoresStoppedOnesAndCountsSkippedJunk() {
    let text = [line(100, secs: 600), line(200, secs: 1200), line(50, secs: 5, reason: "stopped"), "garbage"]
      .joined(separator: "\n")
    let scan = PassRecord.scan(inLines: text)
    #expect(scan.last?.due == 200 && scan.last?.duration == 1200)
    #expect(scan.skippedLines == 1)
    #expect(PassRecord.last(inLines: "") == nil)
    #expect(PassRecord.scan(inLines: "").skippedLines == 0)
  }

  @Test func aMalformedPlanIsAnErrorNotAnEmptyPlan() {
    #expect(throws: (any Error).self) { try DuePlan.decode(Data("{nope".utf8)) }
  }

  private func freshness(due: Int) throws -> Freshness {
    var f = try Freshness.decode(fixture("freshness"))
    f.dueNow = due
    return f
  }

  @Test func theNextPassIsScaledFromTheLastOne() throws {
    let last = PassRecord(startedAt: t0, endedAt: t0.addingTimeInterval(3600), due: 200, done: 200)
    let estimate = NextPassEstimate(freshness: try freshness(due: 50), last: last)
    #expect(estimate.boards == 50 && estimate.duration == 900)
  }

  @Test func aSmallLastPassOrNoneGivesNoDuration() throws {
    let small = PassRecord(startedAt: t0, endedAt: t0.addingTimeInterval(10), due: 3, done: 3)
    #expect(NextPassEstimate(freshness: try freshness(due: 50), last: small).duration == nil)
    #expect(NextPassEstimate(freshness: try freshness(due: 50), last: nil).duration == nil)
    let big = PassRecord(startedAt: t0, endedAt: t0.addingTimeInterval(10), due: 300, done: 300)
    #expect(NextPassEstimate(freshness: try freshness(due: 0), last: big).duration == nil)
  }
}

struct RefreshPolicyTests {
  private let now = Date(timeIntervalSince1970: 1_000_000)
  private let batching = RefreshPolicy.Batching(boards: 100, maxWaitHours: 12)

  /// A plan made `age` seconds ago over 4 hours either side, one lane.
  private func plan(_ dueAt: [Int], age: TimeInterval = 60, lanes: [String: [Int]]? = nil) -> DuePlan {
    let all = lanes ?? ["greenhouse": dueAt]
    return DuePlan(
      updatedAt: now.addingTimeInterval(-age), staleHours: 24, heavyStaleHours: 24, hours: 4,
      lanes: all.mapValues { DuePlan.Lane(dueAt: $0, waitedAt: waits($0), heavy: false) })
  }

  /// The wait of a lane whose due boards stay due: hours since its current run of due hours began.
  private func waits(_ dueAt: [Int]) -> [Int] {
    var since: Int?
    return dueAt.indices.map { i in
      guard dueAt[i] > 0 else {
        since = nil
        return 0
      }
      since = since ?? i
      return i - since!
    }
  }

  private func decide(
    keep: Bool = true, held: Bool = false, owner: Bool = false, active: Bool = false, ended: Date? = nil,
    plan: DuePlan?, batching: RefreshPolicy.Batching? = nil
  ) -> RefreshPolicy.Decision {
    RefreshPolicy.decide(
      keepRefreshing: keep, held: held, needsOwner: owner, active: active, lastEnded: ended, cooldown: 1800,
      plan: plan, batching: batching ?? self.batching, now: now)
  }

  @Test func looksBeforeDecidingWithoutAPlan() {
    #expect(decide(plan: nil) == .look)
  }

  @Test func looksAgainWhenThePlanIsOldOrPredatesTheLastPass() {
    #expect(decide(plan: plan([0, 0, 0, 0, 500, 500, 500, 500, 500], age: 2 * 3600)) == .look)
    // Made before the last pass ended (and the cooldown is over): what is due has changed since.
    let ended = now.addingTimeInterval(-1900)
    #expect(decide(ended: ended, plan: plan([0, 0, 0, 0, 500, 500, 500, 500, 500], age: 2000)) == .look)
  }

  @Test func startsWhenABatchIsDue() {
    #expect(decide(plan: plan([0, 0, 0, 0, 150, 150, 150, 150, 150])) == .startNow)
  }

  @Test func waitsForTheBatchInsteadOfRunningForAFewBoards() {
    let p = plan([0, 0, 0, 0, 3, 3, 40, 120, 130])
    #expect(decide(plan: p) == .wait(until: p.updatedAt.addingTimeInterval(3 * 3600), why: .batch(boards: 120)))
  }

  @Test func aBoardThatWaitedLongEnoughStartsAPassAlone() {
    // Due since 3 hours ago; with a 5-hour limit the pass starts 2 hours from now with the 2 boards then due.
    let p = plan([0, 2, 2, 2, 2, 2, 2, 2, 2])
    let short = RefreshPolicy.Batching(boards: 100, maxWaitHours: 5)
    #expect(decide(plan: p, batching: short) == .wait(until: p.updatedAt.addingTimeInterval(2 * 3600), why: .waited(boards: 2)))
  }

  @Test func nothingDueWaitsForTheNextLook() {
    let p = plan([0, 0, 0, 0, 0, 0, 0, 0, 0])
    #expect(decide(plan: p) == .wait(until: p.updatedAt.addingTimeInterval(RefreshPolicy.planLifetime), why: .nothingDue))
  }

  @Test func countsOnlyTheChosenLanes() {
    let p = plan([], lanes: ["workday": [0, 0, 0, 0, 500, 500, 500, 500, 500], "greenhouse": [0, 0, 0, 0, 1, 1, 1, 1, 1]])
    #expect(decide(plan: p, batching: .init(lanes: ["greenhouse"], boards: 100, maxWaitHours: 12)) != .startNow)
    #expect(decide(plan: p, batching: .init(lanes: ["workday"], boards: 100, maxWaitHours: 12)) == .startNow)
  }

  @Test func restsOutTheCooldownAfterAPass() {
    let ended = now.addingTimeInterval(-600)
    let fresh = DuePlan(
      updatedAt: now.addingTimeInterval(-60), staleHours: 24, heavyStaleHours: 24, hours: 4,
      lanes: ["greenhouse": .init(dueAt: [0, 0, 0, 0, 500, 500, 500, 500, 500], heavy: false)])
    #expect(decide(ended: ended, plan: fresh) == .wait(until: ended.addingTimeInterval(1800), why: .cooldown))
    #expect(decide(ended: ended, plan: nil) == .wait(until: ended.addingTimeInterval(1800), why: .cooldown))
  }

  @Test func neverStartsWhileSwitchedOffHeldRunningOrBroken() {
    let p = plan([0, 0, 0, 0, 500, 500, 500, 500, 500])
    #expect(decide(keep: false, plan: p) == .idle)
    #expect(decide(held: true, plan: p) == .idle)
    #expect(decide(active: true, plan: p) == .idle)
    #expect(decide(owner: true, plan: p) == .idle)
  }

  @Test func waitIsMeasuredFromTheCurrentRunOfDueHours() {
    // Due now, not due for three hours (the empty-board back-off), then due again: it has not waited four hours.
    let p = plan([0, 0, 0, 0, 1, 0, 0, 0, 1])
    let short = RefreshPolicy.Batching(boards: 100, maxWaitHours: 3)
    #expect(decide(plan: p, batching: short) == .wait(until: p.updatedAt.addingTimeInterval(RefreshPolicy.planLifetime), why: .nothingDue))
  }

  @Test func aBoardThatJustBecameDueDoesNotInheritAnotherBoardsWait() {
    // One board due for 11 hours drops out at +1 h; another, due from now, keeps the count above zero.
    var p = plan([0, 0, 0, 0, 1, 1, 1, 1, 1])
    p.lanes["greenhouse"]?.waitedAt = [0, 0, 0, 0, 0, 1, 2, 3, 4]
    let short = RefreshPolicy.Batching(boards: 100, maxWaitHours: 12)
    #expect(decide(plan: p, batching: short) == .wait(until: p.updatedAt.addingTimeInterval(RefreshPolicy.planLifetime), why: .nothingDue))
  }

  @Test func noLanesMeansNothingDue() {
    let p = plan([0, 0, 0, 0, 500, 500, 500, 500, 500])
    #expect(decide(plan: p, batching: .init(lanes: [], boards: 100, maxWaitHours: 12)) != .startNow)
  }

  @Test func looksAgainWhenThePlanUsedOtherHorizons() {
    let p = plan([0, 0, 0, 0, 500, 500, 500, 500, 500])
    #expect(decide(plan: p, batching: .init(boards: 100, maxWaitHours: 12, staleHours: 12)) == .look)
    #expect(decide(plan: p, batching: .init(boards: 100, maxWaitHours: 12, heavyStaleHours: 72)) == .look)
  }

  @Test func aFailedLookStartsNothingFromAnOlderPlan() {
    let p = plan([0, 0, 0, 0, 500, 500, 500, 500, 500])
    let failed = RefreshPolicy.decide(
      keepRefreshing: true, held: false, needsOwner: false, active: false, lastEnded: nil, cooldown: 1800, plan: p,
      batching: batching, lookFailed: true, now: now)
    #expect(failed == .look)
  }

  @Test func neverRestsLessThanTheMinimumCooldown() {
    let ended = now.addingTimeInterval(-60)
    let zero = RefreshPolicy.decide(
      keepRefreshing: true, held: false, needsOwner: false, active: false, lastEnded: ended, cooldown: 0, plan: nil,
      batching: batching, now: now)
    #expect(zero == .wait(until: ended.addingTimeInterval(RefreshPolicy.minimumCooldown), why: .cooldown))
  }

  @Test func decodesWhatTheRunnerWrites() throws {
    let json = #"{"updatedAt":"2026-12-24T10:00:00.000Z","staleHours":24,"heavyStaleHours":48,"hours":1,"lanes":{"workday":{"heavy":true,"dueAt":[3,5,9],"waitedAt":[0,1,2]},"greenhouse":{"heavy":false,"dueAt":[0,1,2],"waitedAt":[0,0,1]}}}"#
    let plan = try DuePlan.decode(Data(json.utf8))
    #expect(plan.dueNow(lanes: nil) == 6)
    #expect(plan.dueNow(lanes: ["workday"]) == 5)
    #expect(plan.lanes["workday"]?.heavy == true)
  }
}

struct FreshnessPercentileTests {
  @Test func p90IsUsedForFreshnessSoAFewFailingBoardsDoNotMakeItRed() throws {
    let old = "2026-11-01T00:00:00.000Z"
    let fresh = "2026-11-29T00:00:00.000Z"
    let json = #"{"updatedAt":"2026-11-29T00:00:00.000Z","total":10,"oldestCompletedAt":"\#(old)","p90CompletedAt":"\#(fresh)","medianCompletedAt":"\#(fresh)","failing":1,"buckets":{"lt1d":9,"d14plus":1},"lanes":{"greenhouse":{"total":10,"oldestCompletedAt":"\#(old)","p90CompletedAt":"\#(fresh)","failing":1,"buckets":{"lt1d":9,"d14plus":1}}}}"#
    let f = try Freshness.decode(Data(json.utf8))
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let now = formatter.date(from: fresh)!
    #expect(f.failing == 1)
    #expect(f.p90Age(now: now) == 0)
    #expect((f.oldestAge(now: now) ?? 0) > 20 * 86_400)
    #expect(!f.isOverdue(now: now))
    #expect(f.lanes["greenhouse"]?.failing == 1)
    #expect(f.lanes["greenhouse"]?.p90Age(now: now) == 0)
  }

  @Test func olderFilesWithoutP90FallBackToTheOldestAge() throws {
    let f = try Freshness.decode(fixture("freshness"))
    #expect(f.p90Age(now: f.oldestCompletedAt!) == f.oldestAge(now: f.oldestCompletedAt!))
    #expect(f.lanes["greenhouse"]?.p90Age(now: f.oldestCompletedAt!) == f.oldestAge(now: f.oldestCompletedAt!))
  }

  @Test func explicitNullP90MeansNotYetNinetyPercentInsteadOfFallingBack() throws {
    let old = "2026-11-01T00:00:00.000Z"
    let json = #"{"updatedAt":"2026-11-29T00:00:00.000Z","total":10,"oldestCompletedAt":"\#(old)","p90CompletedAt":null,"failing":3,"buckets":{"never":3,"d14plus":7},"lanes":{"greenhouse":{"total":10,"oldestCompletedAt":"\#(old)","p90CompletedAt":null,"failing":3,"buckets":{"never":3,"d14plus":7}}}}"#
    let f = try Freshness.decode(Data(json.utf8))
    #expect(f.p90Age() == nil)
    #expect(f.oldestAge() != nil)
    #expect(f.lanes["greenhouse"]?.p90Age() == nil)
    #expect(f.lanes["greenhouse"]?.oldestAge() != nil)
  }
}
