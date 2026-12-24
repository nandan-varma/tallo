import AppKit
import SwiftUI
import TalloSweepKit

/// Every board with its age, and the three things to do with one: pin it, skip it, collect it now.
struct BoardsView: View {
  @Bindable var model: SweepModel
  @State private var search = ""
  @State private var filter = Filter.all
  @State private var lane = Self.anyLane
  @State private var selection = Set<String>()
  @State private var sortOrder = [KeyPathComparator(\BoardItem.completedSort)]

  private static let anyLane = "All lanes"
  private static let noLane = "No lane"

  enum Filter: String, CaseIterable, Identifiable {
    case all = "All", stale = "Stale", failed = "Failed", pinned = "Pinned", skipped = "Skipped"
    var id: String { rawValue }
  }

  var body: some View {
    // One clock and one pass over the boards per body; table cells only format what is already here. Reading the
    // model's minute redraws the ages every minute even when the board list itself has not changed.
    let _ = model.minute
    let now = Date.now
    let rows = items(now: now)
    let laneOptions = lanes
    Table(rows, selection: $selection, sortOrder: $sortOrder) {
      TableColumn("Board", value: \BoardItem.name) { row in
        BoardNameCell(item: row)
      }
      TableColumn("Platform", value: \BoardItem.platform) { row in
        Text(row.platform).foregroundStyle(.secondary).lineLimit(1).help(row.platform)
      }
      .width(min: 90, ideal: 120, max: 200)
      TableColumn("Lane", value: \BoardItem.lane) { row in
        Text(row.lane).foregroundStyle(.secondary).lineLimit(1)
      }
      .width(min: 90, ideal: 130, max: 200)
      TableColumn("Last completed", value: \BoardItem.completedSort) { row in
        AgeCell(lastCompleted: row.board.lastCompletedAt, now: now)
      }
      .width(min: 90, ideal: 110, max: 150)
      TableColumn("Status", value: \BoardItem.statusSort) { row in
        StatusCell(item: row)
      }
      .width(min: 120, ideal: 180, max: 340)
    }
    .contextMenu(forSelectionType: String.self) { ids in
      BoardMenu(model: model, ids: ids)
    } primaryAction: { ids in
      BoardActions.collect(ids: ids, model: model)
    }
    .overlay { emptyState(rows: rows) }
    .searchable(text: $search, prompt: "Search boards")
    .navigationTitle("Boards")
    .navigationSubtitle("\(rows.count) of \(model.boards.count) boards")
    .toolbar {
      ToolbarItemGroup {
        Picker("Show", selection: $filter) {
          ForEach(Filter.allCases) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
        .accessibilityLabel("Filter boards")
        Picker("Lane", selection: $lane) {
          Text(Self.anyLane).tag(Self.anyLane)
          ForEach(laneOptions, id: \.self) { Text(laneTitle($0)).tag($0) }
          Text(Self.noLane).tag(Self.noLane)
        }
        .pickerStyle(.menu)
        .accessibilityLabel("Lane")
      }
    }
    .safeAreaInset(edge: .bottom, spacing: 0) { statusBar }
    .onChange(of: filter) { _, _ in selection = [] }
    .onChange(of: lane) { _, _ in selection = [] }
    .onChange(of: search) { _, _ in selection = [] }
    .frame(minWidth: 620, minHeight: 360)
    .task {
      while !Task.isCancelled {
        await model.loadBoards()
        try? await Task.sleep(for: .seconds(10))  // cancelled when the window closes
      }
    }
  }

  private var lanes: [String] {
    SweepStatus.Lane.sortedNames(Array(Set(model.boards.compactMap(\.lane))))
  }

  /// The visible boards in the table's sort order: filtered once, converted once, then sorted.
  private func items(now: Date) -> [BoardItem] {
    let stale = Double(model.settings.staleHours) * 3600
    let words = search.lowercased().split(separator: " ")
    let pinned = model.choices.pinned
    let skipped = model.choices.skipped
    var rows: [BoardItem] = []
    rows.reserveCapacity(model.boards.count)
    for board in model.boards {
      let isSkipped = skipped.contains(board.id)
      switch filter {
      case .all: break
      case .stale:
        if isSkipped || board.dead { continue }
        if let completed = board.lastCompletedAt, now.timeIntervalSince(completed) <= stale { continue }
      case .failed:
        if !board.isFailed { continue }
      case .pinned:
        if !pinned.contains(board.id) { continue }
      case .skipped:
        if !isSkipped { continue }
      }
      if lane == Self.noLane ? board.lane != nil : (lane != Self.anyLane && board.lane != lane) { continue }
      if !words.isEmpty {
        let id = board.id.lowercased()
        if !words.allSatisfy({ id.contains($0) }) { continue }
      }
      rows.append(
        BoardItem(
          board: board, pinned: pinned.contains(board.id), skipped: isSkipped, run: model.boardRuns[board.id],
          lane: board.lane.map(laneTitle) ?? "No lane"))
    }
    return rows.sorted(using: sortOrder)
  }

  @ViewBuilder private func emptyState(rows: [BoardItem]) -> some View {
    if model.boards.isEmpty {
      ContentUnavailableView(
        "No boards yet", systemImage: "list.bullet",
        description: Text("The list appears after the first look at the boards. Refresh the sweep from the menu bar."))
    } else if rows.isEmpty {
      if search.isEmpty {
        ContentUnavailableView(
          "No boards match", systemImage: "line.3.horizontal.decrease.circle",
          description: Text("Try another filter or lane."))
      } else {
        ContentUnavailableView.search(text: search)
      }
    }
  }

  private var statusBar: some View {
    HStack(spacing: 10) {
      if selection.isEmpty {
        Text("Double-click a board to collect it now; right-click to pin, skip or copy its ID.")
          .foregroundStyle(.secondary)
        Spacer(minLength: 8)
      } else {
        let allPinned = selection.allSatisfy { model.choices.pinned.contains($0) }
        let allSkipped = selection.allSatisfy { model.choices.skipped.contains($0) }
        Text("\(selection.count) selected").foregroundStyle(.secondary).monospacedDigit()
        Spacer(minLength: 8)
        Button(allPinned ? "Unpin" : "Pin") {
          BoardActions.setPinned(!allPinned, ids: selection, model: model)
        }
        .help(allPinned ? "Unpin the selected boards" : "Pin the selected boards: run first in their lanes")
        Button(allSkipped ? "Stop Skipping" : "Skip") {
          BoardActions.setSkipped(!allSkipped, ids: selection, model: model)
        }
        .help(allSkipped ? "Run the selected boards again" : "Skip the selected boards: never run them")
        Button("Collect Now") {
          BoardActions.collect(ids: selection, model: model)
        }
        .disabled(!BoardActions.canCollect(ids: selection, model: model))
        .help("Collect the selected boards now (up to \(SweepModel.maxHandRuns) at a time; not boards completed in the last hour)")
      }
    }
    .font(.caption)
    .buttonStyle(.borderless)
    .controlSize(.small)
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(.bar)
    .overlay(alignment: .top) { Divider() }
  }
}

// MARK: - Rows

/// One table row, with the facts the columns sort by worked out once per body.
private nonisolated struct BoardItem: Identifiable, Equatable, Sendable {
  let id: String
  let board: BoardEntry
  let name: String
  let platform: String
  let lane: String
  let completedSort: Date
  let pinned: Bool
  let skipped: Bool
  let run: SweepModel.BoardRun?
  let statusSort: String

  init(board: BoardEntry, pinned: Bool, skipped: Bool, run: SweepModel.BoardRun?, lane: String) {
    self.board = board
    id = board.id
    name = board.name
    platform = board.platform
    self.lane = lane
    // Never completed sorts as the oldest board.
    completedSort = board.lastCompletedAt ?? .distantPast
    self.pinned = pinned
    self.skipped = skipped
    self.run = run
    switch run {
    case .running: statusSort = "0 running"
    case .finished(let ok, let detail): statusSort = (ok ? "1 done " : "2 failed ") + detail
    case nil: statusSort = pinned ? "3 pinned" : skipped ? "4 skipped" : "5 none"
    }
  }
}

private struct BoardNameCell: View {
  let item: BoardItem

  var body: some View {
    HStack(spacing: 6) {
      Text(item.name)
        .lineLimit(1).truncationMode(.middle)
        .foregroundStyle(item.skipped || item.board.dead ? .secondary : .primary)
      if item.board.dead { BoardTag(text: "Dead") }
      if item.board.isFailed { BoardTag(text: "Failed", tint: .orange) }
    }
    .help(item.id)
  }
}

private struct BoardTag: View {
  let text: String
  var tint: Color = .secondary

  var body: some View {
    Text(text).font(.caption2.weight(.medium)).foregroundStyle(tint)
      .padding(.horizontal, 5).padding(.vertical, 1)
      .background(.quaternary, in: .capsule)
      .fixedSize()
  }
}

private struct AgeCell: View {
  let lastCompleted: Date?
  let now: Date

  var body: some View {
    let age = lastCompleted.map { max(0, now.timeIntervalSince($0)) }
    Group {
      if let age {
        Text(Format.shortAge(age)).monospacedDigit()
          .foregroundStyle(age >= Freshness.warnAfter ? Color.orange : Color.secondary)
          .accessibilityLabel("Last completed \(Format.age(age)) ago")
      } else {
        Text("never").foregroundStyle(.secondary)
          .accessibilityLabel("Never completed")
      }
    }
  }
}

private struct StatusCell: View {
  let item: BoardItem

  var body: some View {
    Group {
      switch item.run {
      case .running:
        Label("Collecting…", systemImage: "arrow.triangle.2.circlepath")
          .foregroundStyle(.blue).lineLimit(1)
      case .finished(let ok, let detail):
        Label(detail, systemImage: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
          .foregroundStyle(ok ? Color.green : Color.orange).lineLimit(2).help(detail)
      case nil:
        if item.pinned {
          Label("Pinned", systemImage: "pin.fill")
            .foregroundStyle(.blue).lineLimit(1).help("Runs first in its lane")
        } else if item.skipped {
          Label("Skipped", systemImage: "nosign")
            .foregroundStyle(.secondary).lineLimit(1).help("Never runs until you stop skipping it")
        } else {
          Text("—").foregroundStyle(.tertiary)
        }
      }
    }
    .font(.caption)
  }
}

// MARK: - Menu and actions

private struct BoardMenu: View {
  let model: SweepModel
  let ids: Set<String>

  var body: some View {
    if !ids.isEmpty {
      let allPinned = ids.allSatisfy { model.choices.pinned.contains($0) }
      let allSkipped = ids.allSatisfy { model.choices.skipped.contains($0) }
      Button(allPinned ? "Unpin" : "Pin") {
        BoardActions.setPinned(!allPinned, ids: ids, model: model)
      }
      Button(allSkipped ? "Stop Skipping" : "Skip") {
        BoardActions.setSkipped(!allSkipped, ids: ids, model: model)
      }
      Divider()
      Button("Collect Now") {
        BoardActions.collect(ids: ids, model: model)
      }
      .disabled(!BoardActions.canCollect(ids: ids, model: model))
      Button(ids.count == 1 ? "Copy Board ID" : "Copy \(ids.count) Board IDs") {
        BoardActions.copyIDs(ids: ids)
      }
    }
  }
}

private enum BoardActions {
  static func setPinned(_ pinned: Bool, ids: Set<String>, model: SweepModel) { model.setPinned(pinned, ids) }

  static func setSkipped(_ skipped: Bool, ids: Set<String>, model: SweepModel) { model.setSkipped(skipped, ids) }

  /// Each board collected by hand is its own runner process, so only a few run at once.
  static func canCollect(ids: Set<String>, model: SweepModel) -> Bool {
    let new = ids.filter { model.boardRuns[$0] != .running && !model.collectedRecently($0) }.count
    return new > 0 && model.handRunsInFlight + new <= SweepModel.maxHandRuns
  }

  static func collect(ids: Set<String>, model: SweepModel) {
    guard canCollect(ids: ids, model: model) else { return }
    for id in ids.sorted() where !model.collectedRecently(id) {
      model.runBoard(id)
    }
  }

  static func copyIDs(ids: Set<String>) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(ids.sorted().joined(separator: "\n"), forType: .string)
  }
}
