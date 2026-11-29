import Foundation
import Testing

@testable import TalloSweepKit

private func fixture(_ name: String) throws -> Data {
  let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
  return try Data(contentsOf: url)
}

struct FreshnessTests {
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
}

struct PassTests {
  private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
  private func line(_ due: Int, secs: Int, reason: String = "finished") -> String {
    let f = ISO8601DateFormatter()
    return
      #"{"startedAt":"\#(f.string(from: t0))","endedAt":"\#(f.string(from: t0.addingTimeInterval(Double(secs))))","reason":"\#(reason)","due":\#(due),"done":\#(due),"failed":0,"stuck":0,"rowsWritten":5}"#
  }

  @Test func theLastFinishedPassIgnoresStoppedOnesAndJunk() {
    let text = [line(100, secs: 600), line(200, secs: 1200), line(50, secs: 5, reason: "stopped"), "garbage"]
      .joined(separator: "\n")
    let last = PassRecord.last(inLines: text)
    #expect(last?.due == 200 && last?.duration == 1200)
    #expect(PassRecord.last(inLines: "") == nil)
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
  private let now = Date(timeIntervalSince1970: 10_000)
  private func decide(
    keep: Bool = true, held: Bool = false, owner: Bool = false, active: Bool = false, ended: Date? = nil
  ) -> RefreshPolicy.Decision {
    RefreshPolicy.decide(
      keepRefreshing: keep, held: held, needsOwner: owner, active: active, lastEnded: ended, cooldown: 1800, now: now)
  }

  @Test func startsAtOnceWhenNothingRanYet() { #expect(decide() == .startNow) }

  @Test func waitsOutTheCooldownAfterAPass() {
    let ended = now.addingTimeInterval(-600)
    #expect(decide(ended: ended) == .wait(until: ended.addingTimeInterval(1800)))
    #expect(decide(ended: now.addingTimeInterval(-1800)) == .startNow)
  }

  @Test func neverStartsWhileSwitchedOffHeldRunningOrBroken() {
    #expect(decide(keep: false) == .idle)
    #expect(decide(held: true) == .idle)
    #expect(decide(active: true) == .idle)
    #expect(decide(owner: true) == .idle)
  }
}
