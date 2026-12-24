import Foundation

/// The boards the owner pinned (run first) or skipped (never run): `boards.json`, which the runner reads at the start
/// of a pass and again every few seconds while one runs.
public struct BoardChoices: Equatable, Sendable {
  public var pinned: Set<String> = []
  public var skipped: Set<String> = []

  public init(pinned: Set<String> = [], skipped: Set<String> = []) {
    self.pinned = pinned
    self.skipped = skipped
  }

  /// Pinning a skipped board un-skips it, and the other way round: a board is one or the other.
  public mutating func togglePin(_ id: String) {
    if pinned.remove(id) == nil {
      pinned.insert(id)
      skipped.remove(id)
    }
  }

  public mutating func toggleSkip(_ id: String) {
    if skipped.remove(id) == nil {
      skipped.insert(id)
      pinned.remove(id)
    }
  }
}

public struct BoardChoicesFile: Sendable {
  public let url: URL

  public init(url: URL) { self.url = url }

  private struct Body: Codable {
    var pinned: [String] = []
    var skipped: [String] = []
  }

  /// What is saved; empty when there is no file. A file that is not valid throws, so a bad one is never overwritten
  /// by an empty list.
  public func read() throws -> BoardChoices {
    guard let data = try SweepFile.readIfPresent(url), !data.isEmpty else { return BoardChoices() }
    let body = try JSONDecoder().decode(Body.self, from: data)
    return BoardChoices(pinned: Set(body.pinned), skipped: Set(body.skipped))
  }

  /// Written to a temporary file and renamed over the target, so the runner never reads half a file.
  public func write(_ choices: BoardChoices) throws {
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    try encoder.encode(Body(pinned: choices.pinned.sorted(), skipped: choices.skipped.sorted())).write(
      to: url, options: .atomic)
  }
}
