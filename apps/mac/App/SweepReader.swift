import Foundation
import TalloSweepKit

/// One read of the sweep's files, done off the main actor.
struct SweepSnapshot: Sendable {
  var status: SweepStatus?
  /// Only read on some polls (the log changes slowly).
  var events: [SweepEvent]?
  var freshness: Freshness?
  var plan: DuePlan?
  var lastPass: PassRecord?
  /// What the control file orders: it outlives a pass, so it is the truth about a lane's settings.
  var laneControls: [String: ControlFile.LaneControl] = [:]
  var budget: Int?
  /// Sweep files that exist but could not be read or decoded on this read. Missing files are normal.
  var readErrors: [String] = []
}

/// The whole board list, read when the Boards window is open.
struct BoardsSnapshot: Sendable {
  /// Nil when the index has not changed since the last read, is absent, or could not be read.
  var boards: [BoardEntry]?
  /// Nil when `boards.json` exists but could not be read or decoded, so the last choices stay in force.
  var choices: BoardChoices?
  var modified: Date?
  /// Sweep files that exist but could not be read or decoded on this read.
  var readErrors: [String] = []
}

enum SweepReader {
  @concurrent
  static func read(_ paths: SweepPaths, includeEvents: Bool) async -> SweepSnapshot {
    var errors: [String] = []
    func note(_ name: String, _ error: any Error) {
      let message = "Could not read \(name): \(error.localizedDescription)"
      errors.append(message)
      SweepLog.files.error("\(message, privacy: .public)")
    }

    var status: SweepStatus?
    do {
      if let data = try SweepFile.readIfPresent(paths.status) { status = try SweepStatus.decode(data) }
    } catch { note("status.json", error) }
    var events: [SweepEvent]?
    if includeEvents {
      do { events = try EventLog(url: paths.events).recent(limit: 40).events }
      catch { note("events.jsonl", error) }
    }
    var freshness: Freshness?
    do {
      if let data = try SweepFile.readIfPresent(paths.freshness) { freshness = try Freshness.decode(data) }
    } catch { note("freshness.json", error) }
    var plan: DuePlan?
    do {
      if let data = try SweepFile.readIfPresent(paths.plan) { plan = try DuePlan.decode(data) }
    } catch { note("plan.json", error) }
    let control = ControlFile(url: paths.control)
    var laneControls: [String: ControlFile.LaneControl] = [:]
    var budget: Int?
    do {
      laneControls = try control.lanes()
      budget = try control.maxRowsWritten()
    } catch { note("control.json", error) }
    return SweepSnapshot(
      status: status, events: events, freshness: freshness, plan: plan,
      lastPass: PassRecord.scan(inLines: tail(of: paths.passes, bytes: 16_000)).last,
      laneControls: laneControls, budget: budget, readErrors: errors)
  }

  /// `boards-index.json` is large (about 2 MB), so it is read only when someone is looking at it, and only when it
  /// changed since `known` (its modification date at the last read).
  @concurrent
  static func readBoards(_ paths: SweepPaths, unlessModified known: Date? = nil) async -> BoardsSnapshot {
    var errors: [String] = []
    func note(_ name: String, _ error: any Error) {
      let message = "Could not read \(name): \(error.localizedDescription)"
      errors.append(message)
      SweepLog.files.error("\(message, privacy: .public)")
    }

    // boards.json is small and may be edited outside the app, so it is always read; only the index is gated.
    var choices: BoardChoices?
    do { choices = try BoardChoicesFile(url: paths.boards).read() }
    catch { note("boards.json", error) }

    var boards: [BoardEntry]?
    var modified: Date?
    if FileManager.default.fileExists(atPath: paths.boardsIndex.path) {
      do {
        let stamp = try paths.boardsIndex.resourceValues(forKeys: [.contentModificationDateKey])
          .contentModificationDate
        if known == nil || stamp != known {
          let data = try Data(contentsOf: paths.boardsIndex)
          boards = try BoardEntry.decodeList(data)
        }
        modified = stamp
      } catch {
        // Leave the stamp unset so the next read tries again rather than treating the failure as unchanged.
        modified = nil
        note("boards-index.json", error)
      }
    }
    return BoardsSnapshot(boards: boards, choices: choices, modified: modified, readErrors: errors)
  }

  /// The last few lines a process printed, for explaining a crash or a board's result.
  @concurrent
  static func logTail(_ url: URL, lines: Int = 6, bytes: Int = 3000) async -> String {
    tail(of: url, bytes: bytes).split(separator: "\n").suffix(lines).joined(separator: "\n")
  }

  /// Best effort: a missing or unreadable log is shown as empty and never blocks anything.
  nonisolated private static func tail(of url: URL, bytes: Int) -> String {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return "" }
    defer { try? handle.close() }
    guard let size = try? handle.seekToEnd() else { return "" }
    try? handle.seek(toOffset: size > UInt64(bytes) ? size - UInt64(bytes) : 0)
    return String(decoding: (try? handle.readToEnd()) ?? Data(), as: UTF8.self)
  }
}
