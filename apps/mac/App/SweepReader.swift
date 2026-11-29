import Foundation
import TalloSweepKit

/// One read of the sweep's files, done off the main actor.
struct SweepSnapshot: Sendable {
  var status: SweepStatus?
  /// Only read on some polls (the log changes slowly).
  var events: [SweepEvent]?
  var freshness: Freshness?
  var lastPass: PassRecord?
  /// What the control file orders: it outlives a pass, so it is the truth about a lane's settings.
  var laneControls: [String: ControlFile.LaneControl] = [:]
  var budget: Int?
}

/// The whole board list, read when the Boards window is open.
struct BoardsSnapshot: Sendable {
  var boards: [BoardEntry]
  var choices: BoardChoices
}

enum SweepReader {
  @concurrent
  static func read(_ paths: SweepPaths, includeEvents: Bool) async -> SweepSnapshot {
    let status = (try? Data(contentsOf: paths.status)).flatMap { try? SweepStatus.decode($0) }
    let events = includeEvents ? EventLog(url: paths.events).recent(limit: 40) : nil
    let freshness = (try? Data(contentsOf: paths.freshness)).flatMap { try? Freshness.decode($0) }
    let control = ControlFile(url: paths.control)
    return SweepSnapshot(
      status: status, events: events, freshness: freshness,
      lastPass: PassRecord.last(inLines: tail(of: paths.passes, bytes: 16_000)),
      laneControls: control.lanes(), budget: control.maxRowsWritten())
  }

  /// `boards-index.json` is large (about 2 MB), so it is read only when someone is looking at it.
  @concurrent
  static func readBoards(_ paths: SweepPaths) async -> BoardsSnapshot? {
    guard let data = try? Data(contentsOf: paths.boardsIndex), let boards = try? BoardEntry.decodeList(data) else {
      return nil
    }
    let choices = (try? BoardChoicesFile(url: paths.boards).read()) ?? BoardChoices()
    return BoardsSnapshot(boards: boards, choices: choices)
  }

  /// The last few lines a process printed, for explaining a crash or a board's result.
  @concurrent
  static func logTail(_ url: URL, lines: Int = 6, bytes: Int = 3000) async -> String {
    tail(of: url, bytes: bytes).split(separator: "\n").suffix(lines).joined(separator: "\n")
  }

  nonisolated private static func tail(of url: URL, bytes: Int) -> String {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return "" }
    defer { try? handle.close() }
    guard let size = try? handle.seekToEnd() else { return "" }
    try? handle.seek(toOffset: size > UInt64(bytes) ? size - UInt64(bytes) : 0)
    return String(decoding: (try? handle.readToEnd()) ?? Data(), as: UTF8.self)
  }
}
