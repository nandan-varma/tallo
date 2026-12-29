import Darwin
import Foundation
import Testing

@testable import TalloSweepKit

struct LogRotationTests {
  private func tempLog() throws -> URL {
    let directory = FileManager.default.temporaryDirectory.appending(
      path: "log-rotation-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory.appending(path: "app-process.log")
  }

  @Test func leavesALogAtOrUnderTheLimitAlone() throws {
    let url = try tempLog()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    try Data(repeating: 1, count: 100).write(to: url)
    #expect(try LogRotation.rotateIfNeeded(url, over: 100) == false)
    #expect(try Data(contentsOf: url).count == 100)
    #expect(!FileManager.default.fileExists(atPath: LogRotation.archiveURL(for: url).path))
  }

  @Test func copiesPastTheLimitToDotOneAndTruncatesTheOriginal() throws {
    let url = try tempLog()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let archive = LogRotation.archiveURL(for: url)
    try Data("older archive".utf8).write(to: archive)
    let content = Data(repeating: 7, count: 101)
    try content.write(to: url)
    #expect(try LogRotation.rotateIfNeeded(url, over: 100))
    #expect(try Data(contentsOf: archive) == content)
    #expect(try Data(contentsOf: url).isEmpty)
    #expect(archive.lastPathComponent == "app-process.log.1")
  }

  @Test func aWriterOpenedWithOAppendContinuesAtTheStartAfterRotation() throws {
    let url = try tempLog()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    try Data(repeating: 1, count: 101).write(to: url)
    let fd = open(url.path, O_WRONLY | O_APPEND)
    defer { close(fd) }
    #expect(try LogRotation.rotateIfNeeded(url, over: 100))
    let next = Data("after\n".utf8)
    _ = next.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
    #expect(try Data(contentsOf: url) == next)
  }

  @Test func aMissingLogIsNotAnError() throws {
    let url = try tempLog().appending(path: "missing.log")
    #expect(try LogRotation.rotateIfNeeded(url, over: 0) == false)
  }
}
