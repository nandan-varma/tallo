import Foundation

/// One line of `events.jsonl`: what the sweep decided, in its own words ("workday: perHost 20 -> 28").
public struct SweepEvent: Decodable, Equatable, Identifiable, Sendable {
  public enum Level: String, Decodable, Sendable { case info, warn }

  public var date: Date
  public var level: Level
  public var message: String
  public var id: String { "\(date.timeIntervalSince1970)|\(message)" }

  enum CodingKeys: String, CodingKey { case date = "t", level, message }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let text = try c.decode(String.self, forKey: .date)
    guard let date = Self.parse(text) else {
      throw DecodingError.dataCorruptedError(forKey: .date, in: c, debugDescription: "Not a date: \(text)")
    }
    self.date = date
    // A missing level is normal; an unknown one fails the line and EventLog skips it.
    level = try c.decodeIfPresent(Level.self, forKey: .level) ?? .info
    message = try c.decode(String.self, forKey: .message)
  }

  public init(date: Date, level: Level = .info, message: String) {
    self.date = date
    self.level = level
    self.message = message
  }

  private static func parse(_ text: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fractional.date(from: text) ?? ISO8601DateFormatter().date(from: text)
  }
}

/// The most recent events of the sweep's log, read from the end of the file so a megabyte of history costs nothing.
public struct EventLog: Sendable {
  public struct Page: Equatable, Sendable {
    public var events: [SweepEvent]
    public var skippedLines: Int
    public init(events: [SweepEvent], skippedLines: Int) {
      self.events = events
      self.skippedLines = skippedLines
    }
  }

  public let url: URL
  public init(url: URL) { self.url = url }

  /// The last `limit` events, oldest first. Lines that do not parse (a partial write, a foreign line) are skipped
  /// and counted; a missing file is empty and one that exists but cannot be read throws.
  public func recent(limit: Int = 30, tailBytes: Int = 96 * 1024) throws -> Page {
    let empty = Page(events: [], skippedLines: 0)
    guard FileManager.default.fileExists(atPath: url.path) else { return empty }
    do {
      let handle = try FileHandle(forReadingFrom: url)
      // Closing a read handle cannot be acted on.
      defer { try? handle.close() }
      let size = try handle.seekToEnd()
      let start = size > UInt64(tailBytes) ? size - UInt64(tailBytes) : 0
      try handle.seek(toOffset: start)
      let data = try handle.readToEnd() ?? Data()
      var lines = String(decoding: data, as: UTF8.self).split(separator: "\n", omittingEmptySubsequences: true)
      if start > 0, !lines.isEmpty { lines.removeFirst() }  // the first line was cut by the offset
      let decoder = JSONDecoder()
      var skipped = 0
      let events = lines.suffix(limit * 2).compactMap { line -> SweepEvent? in
        do {
          return try decoder.decode(SweepEvent.self, from: Data(line.utf8))
        } catch {
          skipped += 1
          return nil
        }
      }
      if skipped > 0 { SweepLog.files.warning("Skipped \(skipped, privacy: .public) unreadable line(s) in events.jsonl") }
      return Page(events: Array(events.suffix(limit)), skippedLines: skipped)
    } catch let error as NSError
      where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError
    {
      return empty
    }
  }
}
