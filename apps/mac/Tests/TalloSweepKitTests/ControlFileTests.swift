import Foundation
import Testing

@testable import TalloSweepKit

struct ControlFileTests {
  private func temporaryFile() -> ControlFile {
    ControlFile(url: FileManager.default.temporaryDirectory.appending(path: "control-\(UUID().uuidString).json"))
  }

  @Test func pausingWritesTheValueAndItsStamp() throws {
    let file = temporaryFile()
    let now = Date(timeIntervalSince1970: 1_800_000_000.5)
    try file.setPaused(true, now: now)
    let content = try file.read()
    #expect((content["global"] as? [String: Any])?["paused"] as? Bool == true)
    #expect((content["_stamps"] as? [String: Any])?["global.paused"] as? Int == 1_800_000_000_500)
  }

  @Test func resumingFlipsTheValueAndMovesTheStamp() throws {
    let file = temporaryFile()
    try file.setPaused(true, now: Date(timeIntervalSince1970: 100))
    try file.setPaused(false, now: Date(timeIntervalSince1970: 200))
    let content = try file.read()
    #expect((content["global"] as? [String: Any])?["paused"] as? Bool == false)
    #expect((content["_stamps"] as? [String: Any])?["global.paused"] as? Int == 200_000)
  }

  @Test func keepsEverythingElseTheCommandLineWrote() throws {
    let file = temporaryFile()
    let existing = #"""
      {"lanes":{"workday":{"concurrency":36}},"global":{"maxInFlight":160},
       "_stamps":{"lanes.workday.concurrency":123}}
      """#
    try Data(existing.utf8).write(to: file.url)
    try file.setPaused(true, now: Date(timeIntervalSince1970: 5))
    let content = try file.read()
    let lanes = content["lanes"] as? [String: Any]
    #expect((lanes?["workday"] as? [String: Any])?["concurrency"] as? Int == 36)
    let global = content["global"] as? [String: Any]
    #expect(global?["maxInFlight"] as? Int == 160)
    #expect(global?["paused"] as? Bool == true)
    let stamps = content["_stamps"] as? [String: Any]
    #expect(stamps?["lanes.workday.concurrency"] as? Int == 123)
  }

  @Test func aMissingFileReadsAsEmpty() throws {
    #expect(try temporaryFile().read().isEmpty)
  }

  @Test func aFileThatIsNotAnObjectIsRefusedNotOverwritten() throws {
    let file = temporaryFile()
    try Data("[1,2]".utf8).write(to: file.url)
    #expect(throws: ControlFile.ControlError.notAnObject) { try file.setPaused(true) }
    #expect(try String(contentsOf: file.url, encoding: .utf8) == "[1,2]")
    #expect(throws: ControlFile.ControlError.notAnObject) { try file.lanes() }
    #expect(throws: ControlFile.ControlError.notAnObject) { try file.maxRowsWritten() }
  }

  @Test func anUnreadableControlFileThrowsInsteadOfReadingAsEmpty() throws {
    let url = FileManager.default.temporaryDirectory.appending(path: "control-dir-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: url) }
    let file = ControlFile(url: url)
    #expect(throws: (any Error).self) { try file.read() }
    #expect(throws: (any Error).self) { try file.lanes() }
    #expect(throws: (any Error).self) { try file.maxRowsWritten() }
  }
}

struct LaneControlTests {
  private func temporaryFile() -> ControlFile {
    ControlFile(url: FileManager.default.temporaryDirectory.appending(path: "control-\(UUID().uuidString).json"))
  }

  @Test func writesWholeNumbersAndFlagsUnderALaneAndStampsThem() throws {
    let file = temporaryFile()
    try file.set(["lanes", "ashby", "concurrency"], to: 3, now: Date(timeIntervalSince1970: 100))
    try file.set(["lanes", "ashby", "enabled"], to: false, now: Date(timeIntervalSince1970: 100))
    try file.set(["budget", "maxRowsWritten"], to: 8_000_000)
    let content = try file.read()
    #expect((content["_stamps"] as? [String: Any])?["lanes.ashby.concurrency"] as? Int == 100_000)
    #expect(try file.lanes() == ["ashby": .init(enabled: false, paused: nil, concurrency: 3)])
    #expect(try file.maxRowsWritten() == 8_000_000)
  }

  @Test func aLaneTheFileDoesNotMentionIsNotListed() throws {
    let file = temporaryFile()
    #expect(try file.lanes().isEmpty && file.maxRowsWritten() == nil)
    try file.setPaused(true)
    #expect(try file.lanes().isEmpty)
  }

  @Test func readsLaneTuningKeys() throws {
    let file = temporaryFile()
    let now = Date(timeIntervalSince1970: 100)
    try file.set(["lanes", "workday", "enabled"], to: true, now: now)
    try file.set(["lanes", "workday", "concurrency"], to: 8, now: now)
    try file.set(["lanes", "workday", "ceiling"], to: 8, now: now)
    try file.set(["lanes", "workday", "perHost"], to: 2, now: now)
    try file.set(["lanes", "workday", "perHostCeiling"], to: 4, now: now)
    try file.set(["lanes", "workday", "gapMs"], to: 250, now: now)
    let control = try #require(try file.lanes()["workday"])
    #expect(
      control == .init(
        enabled: true, paused: nil, concurrency: 8, ceiling: 8, perHost: 2, perHostCeiling: 4, gapMs: 250))
    #expect(control.tuningKeys == ["concurrency", "ceiling", "perHost", "perHostCeiling", "gapMs"])
  }

  @Test func removeDropsTheValueAndStampButKeepsEnabledAndOtherLanes() throws {
    let file = temporaryFile()
    let now = Date(timeIntervalSince1970: 100)
    try file.set(["lanes", "workday", "enabled"], to: true, now: now)
    try file.set(["lanes", "workday", "concurrency"], to: 8, now: now)
    try file.set(["lanes", "workday", "ceiling"], to: 8, now: now)
    try file.set(["lanes", "workday", "perHost"], to: 2, now: now)
    try file.set(["lanes", "workday", "gapMs"], to: 250, now: now)
    try file.set(["lanes", "microsoft", "gapMs"], to: 2000, now: now)
    try file.set(["budget", "maxRowsWritten"], to: 8_000_000, now: now)
    for key in ["concurrency", "ceiling", "perHost", "gapMs"] {
      try file.remove(["lanes", "workday", key])
    }
    try file.remove(["lanes", "microsoft", "gapMs"])
    let content = try file.read()
    let lanes = try #require(content["lanes"] as? [String: Any])
    let workday = try #require(lanes["workday"] as? [String: Any])
    #expect(workday["enabled"] as? Bool == true)
    #expect(workday["concurrency"] == nil && workday["ceiling"] == nil)
    #expect(workday["perHost"] == nil && workday["gapMs"] == nil)
    #expect(lanes["microsoft"] == nil)
    #expect(try file.maxRowsWritten() == 8_000_000)
    let stamps = try #require(content["_stamps"] as? [String: Any])
    #expect(stamps["lanes.workday.enabled"] as? Int == 100_000)
    #expect(stamps["lanes.workday.concurrency"] == nil)
    #expect(stamps["lanes.workday.ceiling"] == nil)
    #expect(stamps["lanes.workday.perHost"] == nil)
    #expect(stamps["lanes.workday.gapMs"] == nil)
    #expect(stamps["lanes.microsoft.gapMs"] == nil)
    #expect(stamps["budget.maxRowsWritten"] as? Int == 100_000)
  }

  @Test func removingAMissingPathChangesNothing() throws {
    let file = temporaryFile()
    try file.remove(["lanes", "workday", "gapMs"])
    #expect(!FileManager.default.fileExists(atPath: file.url.path))
    try file.set(["lanes", "workday", "enabled"], to: true, now: Date(timeIntervalSince1970: 5))
    try file.remove(["lanes", "workday", "gapMs"])
    #expect((try file.read()["lanes"] as? [String: Any])?["workday"] != nil)
  }
}
