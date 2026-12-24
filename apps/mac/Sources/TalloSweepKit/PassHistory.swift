import Foundation

/// One finished pass, a line of `passes.jsonl`.
public struct PassRecord: Decodable, Equatable, Sendable {
  public var startedAt: Date
  public var endedAt: Date
  public var reason: String
  public var due: Int
  public var done: Int
  public var failed: Int
  public var stuck: Int
  public var rowsWritten: Int

  public init(
    startedAt: Date, endedAt: Date, reason: String = "finished", due: Int, done: Int, failed: Int = 0, stuck: Int = 0,
    rowsWritten: Int = 0
  ) {
    (self.startedAt, self.endedAt, self.reason) = (startedAt, endedAt, reason)
    (self.due, self.done, self.failed, self.stuck, self.rowsWritten) = (due, done, failed, stuck, rowsWritten)
  }

  public var duration: TimeInterval { max(0, endedAt.timeIntervalSince(startedAt)) }

  public struct Scan: Equatable, Sendable {
    public var last: PassRecord?
    public var skippedLines: Int
    public init(last: PassRecord?, skippedLines: Int) {
      self.last = last
      self.skippedLines = skippedLines
    }
  }

  /// The last finished pass in the file text, ignoring lines that do not parse and passes the owner stopped.
  public static func last(inLines text: String) -> PassRecord? {
    scan(inLines: text).last
  }

  /// Like `last(inLines:)`, also counting the lines that did not parse.
  public static func scan(inLines text: String) -> Scan {
    var last: PassRecord?
    var skipped = 0
    for line in text.split(separator: "\n").reversed() {
      do {
        let record = try SweepJSON.decoder.decode(PassRecord.self, from: Data(line.utf8))
        if record.reason == "finished" {
          last = record
          break
        }
      } catch {
        skipped += 1
      }
    }
    if skipped > 0 { SweepLog.files.warning("Skipped \(skipped, privacy: .public) unreadable line(s) in passes.jsonl") }
    return Scan(last: last, skippedLines: skipped)
  }
}

/// What the next pass looks like, from the files only.
public struct NextPassEstimate: Equatable, Sendable {
  /// Boards a pass would take if it started now (an upper bound: see `Freshness.dueNow`).
  public var boards: Int
  /// Scaled from the last pass (its duration over its size); nil when there is none or it was too small to scale.
  public var duration: TimeInterval?

  /// A pass of fewer boards than this says too little about the rate of a bigger one.
  public static let minimumBasis = 20

  public init(freshness: Freshness, last: PassRecord?) {
    self.init(boards: freshness.dueNow, last: last)
  }

  /// For a pass of `boards` boards (from the plan).
  public init(boards: Int, last: PassRecord?) {
    self.boards = boards
    if let last, last.due >= Self.minimumBasis, boards > 0 {
      duration = last.duration * Double(boards) / Double(last.due)
    }
  }
}
