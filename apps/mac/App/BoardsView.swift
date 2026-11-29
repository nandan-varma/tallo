import SwiftUI
import TalloSweepKit

/// Every board with its age, and the three things to do with one: pin it, skip it, collect it now.
struct BoardsView: View {
  @Bindable var model: SweepModel
  @State private var search = ""
  @State private var filter = Filter.all
  @State private var lane = Self.anyLane
  @State private var oldestFirst = true

  private static let anyLane = "All lanes"
  private static let noLane = "No lane"

  enum Filter: String, CaseIterable, Identifiable {
    case all = "All", stale = "Stale", failed = "Failed", pinned = "Pinned", skipped = "Skipped"
    var id: String { rawValue }
  }

  var body: some View {
    let rows = visible
    List(rows) { board in
      BoardRow(model: model, board: board, pinned: model.choices.pinned.contains(board.id), skipped: model.choices.skipped.contains(board.id))
    }
    .overlay {
      if model.boards.isEmpty {
        ContentUnavailableView(
          "No boards yet", systemImage: "list.bullet",
          description: Text("The list appears after the first look at the boards. Refresh the sweep from the menu bar."))
      } else if rows.isEmpty {
        ContentUnavailableView.search(text: search)
      }
    }
    .searchable(text: $search, prompt: "Search boards")
    .navigationTitle("Boards")
    .navigationSubtitle("\(rows.count) of \(model.boards.count)")
    .toolbar {
      ToolbarItemGroup {
        Picker("Show", selection: $filter) {
          ForEach(Filter.allCases) { Text($0.rawValue).tag($0) }
        }
        Picker("Lane", selection: $lane) {
          Text(Self.anyLane).tag(Self.anyLane)
          ForEach(lanes, id: \.self) { Text(laneTitle($0)).tag($0) }
          Text(Self.noLane).tag(Self.noLane)
        }
        Toggle(isOn: $oldestFirst) {
          Label("Oldest first", systemImage: oldestFirst ? "arrow.up" : "arrow.down")
        }
        .help(oldestFirst ? "Oldest first" : "Newest first")
      }
    }
    .frame(minWidth: 560, minHeight: 360)
    .task {
      while !Task.isCancelled {
        await model.loadBoards()
        try? await Task.sleep(for: .seconds(10))
      }
    }
  }

  private var lanes: [String] {
    SweepStatus.Lane.sortedNames(Array(Set(model.boards.compactMap(\.lane))))
  }

  private var visible: [BoardEntry] {
    let now = Date.now
    let stale = Double(model.settings.staleHours) * 3600
    let words = search.lowercased().split(separator: " ")
    let kept = model.boards.filter { board in
      let skipped = model.choices.skipped.contains(board.id)
      switch filter {
      case .all: break
      case .stale: if skipped || board.dead || (board.age(now: now) ?? .infinity) <= stale { return false }
      case .failed: if !board.isFailed { return false }
      case .pinned: if !model.choices.pinned.contains(board.id) { return false }
      case .skipped: if !skipped { return false }
      }
      if lane == Self.noLane ? board.lane != nil : (lane != Self.anyLane && board.lane != lane) { return false }
      return words.allSatisfy { board.id.lowercased().contains($0) }
    }
    // Never-completed boards are the oldest of all.
    return kept.sorted {
      let (a, b) = ($0.age(now: now) ?? .infinity, $1.age(now: now) ?? .infinity)
      return a == b ? $0.id < $1.id : (oldestFirst ? a > b : a < b)
    }
  }
}

private struct BoardRow: View {
  let model: SweepModel
  let board: BoardEntry
  let pinned: Bool
  let skipped: Bool

  var body: some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(board.name).lineLimit(1).truncationMode(.middle)
            .foregroundStyle(skipped || board.dead ? .secondary : .primary)
          if board.dead { tag("Dead") }
          if board.isFailed { tag("Failed", tint: .orange) }
        }
        Text("\(board.platform) · \(board.lane.map(laneTitle) ?? "no lane")")
          .font(.caption).foregroundStyle(.tertiary)
        result
      }
      Spacer(minLength: 8)
      age
      Button {
        model.togglePin(board.id)
      } label: {
        Image(systemName: pinned ? "pin.fill" : "pin")
      }
      .help(pinned ? "Unpin" : "Pin: runs first in its lane")
      .accessibilityLabel(pinned ? "Unpin \(board.name)" : "Pin \(board.name)")
      Button {
        model.toggleSkip(board.id)
      } label: {
        Image(systemName: skipped ? "nosign.app.fill" : "nosign")
      }
      .help(skipped ? "Stop skipping" : "Skip: never runs")
      .accessibilityLabel(skipped ? "Stop skipping \(board.name)" : "Skip \(board.name)")
      Button {
        model.runBoard(board.id)
      } label: {
        Image(systemName: "play.circle")
      }
      .disabled(model.boardRuns[board.id] == .running)
      .help("Collect this board now")
      .accessibilityLabel("Collect \(board.name) now")
    }
    .buttonStyle(.borderless)
    .padding(.vertical, 2)
  }

  @ViewBuilder private var age: some View {
    if let age = board.age() {
      Text(Format.shortAge(age)).monospacedDigit()
        .foregroundStyle(age >= Freshness.warnAfter ? Color.orange : Color.secondary)
        .accessibilityLabel("Last completed \(Format.age(age)) ago")
    } else {
      Text("never").foregroundStyle(.secondary)
    }
  }

  @ViewBuilder private var result: some View {
    switch model.boardRuns[board.id] {
    case .running: Label("Collecting...", systemImage: "arrow.triangle.2.circlepath").font(.caption).foregroundStyle(.blue)
    case .finished(let ok, let detail):
      Label(detail, systemImage: ok ? "checkmark.circle" : "exclamationmark.triangle")
        .font(.caption).foregroundStyle(ok ? Color.green : Color.orange).lineLimit(2)
    case nil: EmptyView()
    }
  }

  private func tag(_ text: String, tint: Color = .secondary) -> some View {
    Text(text).font(.caption2.weight(.medium)).foregroundStyle(tint)
      .padding(.horizontal, 6).padding(.vertical, 1).background(.quaternary, in: .capsule)
  }
}
