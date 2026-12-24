import SwiftUI
import TalloSweepKit

/// The lanes (one per group of job-board platforms) with their progress and controls. Lanes with work left come
/// first; the rest fold away.
struct LaneList: View {
  let model: SweepModel
  @State private var expanded: Set<String> = []
  @State private var showOthers = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var names: [String] {
    SweepStatus.Lane.sortedNames(
      Array(Set((model.status?.lanes.map(\.name) ?? []) + (model.freshness?.lanes.keys.map { $0 } ?? []))))
  }

  var body: some View {
    let names = names
    let working = model.isAlive ? names.filter { name in (lane(name)?.remaining ?? 0) > 0 || !enabled(name) || paused(name) } : []
    let others = names.filter { !working.contains($0) }
    if !names.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        SectionHeader(title: "Lanes", trailing: model.isAlive ? "\(working.count) of \(names.count) working" : "\(names.count)")
        VStack(spacing: 0) {
          ForEach(working, id: \.self) { name in
            if name != working.first { Divider() }
            row(name)
          }
        }
        if !others.isEmpty {
          DisclosureGroup(isExpanded: $showOthers) {
            VStack(spacing: 0) {
              ForEach(others, id: \.self) { name in
                if name != others.first { Divider() }
                row(name)
              }
            }
          } label: {
            Text(working.isEmpty ? "Show lanes" : "\(others.count) idle").font(.caption).foregroundStyle(.secondary)
          }
          .padding(.top, working.isEmpty ? 0 : 4)
        }
        if let unlaned = model.freshness?.unlaned, unlaned > 0 {
          Text("\(unlaned) boards are on platforms no lane collects; only `tallo sync` refreshes them.")
            .font(.caption2).foregroundStyle(.tertiary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, 4)
        }
      }
      .panel()
    }
  }

  private func lane(_ name: String) -> SweepStatus.Lane? { model.status?.lanes.first { $0.name == name } }
  private func enabled(_ name: String) -> Bool { model.laneControls[name]?.enabled ?? true }
  private func paused(_ name: String) -> Bool { model.laneControls[name]?.paused ?? false }

  private func row(_ name: String) -> some View {
    LaneRow(
      model: model, name: name, lane: lane(name), fresh: model.freshness?.lanes[name],
      isExpanded: expanded.contains(name)
    ) {
      withAnimation(reduceMotion ? nil : .smooth(duration: 0.25)) {
        if expanded.contains(name) { expanded.remove(name) } else { expanded.insert(name) }
      }
    }
  }
}

private struct LaneRow: View {
  let model: SweepModel
  let name: String
  let lane: SweepStatus.Lane?
  let fresh: Freshness.LaneFreshness?
  let isExpanded: Bool
  let toggle: () -> Void

  private var control: ControlFile.LaneControl? { model.laneControls[name] }
  private var enabled: Bool { control?.enabled ?? true }
  private var paused: Bool { control?.paused ?? false }

  var body: some View {
    VStack(spacing: 6) {
      Button(action: toggle) {
        VStack(spacing: 5) {
          HStack(spacing: 8) {
            Text(laneTitle(name)).font(.callout.weight(.medium))
            if !enabled { Tag("Off") } else if paused { Tag("Held", tint: .yellow) }
            if let lane, lane.stuck > 0 || lane.failedPermanent > 0 { warning(lane) }
            Spacer()
            trailing
            Image(systemName: "chevron.right")
              .font(.caption2.weight(.semibold))
              .foregroundStyle(.tertiary)
              .rotationEffect(.degrees(isExpanded ? 90 : 0))
          }
          if let lane, model.isAlive, lane.due > 0 {
            ProgressView(value: lane.progress).progressViewStyle(.linear).tint(enabled && !paused ? .green : .gray)
            HStack {
              Text(detail(lane)).font(.caption).foregroundStyle(.tertiary).monospacedDigit()
              Spacer()
              if enabled, lane.remaining > 0, model.status?.isEstimating == false { Text(eta(lane)).font(.caption).foregroundStyle(.tertiary).monospacedDigit() }
            }
          }
        }
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(accessibilityTitle)
      .accessibilityHint(isExpanded ? "Hides the controls" : "Shows the controls")

      if isExpanded { controls.transition(.opacity.combined(with: .move(edge: .top))) }
    }
    .padding(.vertical, 7)
  }

  @ViewBuilder private var trailing: some View {
    if let lane, model.isAlive, lane.due > 0 {
      Text("\(lane.done) / \(lane.due)").font(.callout).monospacedDigit().foregroundStyle(.secondary)
    } else if let fresh, let age = fresh.oldestCompletedAt.map({ model.minute.timeIntervalSince($0) }) {
      Text("oldest \(Format.shortAge(age))").font(.callout).monospacedDigit()
        .foregroundStyle(age >= Freshness.warnAfter ? Color.orange : Color.secondary)
    }
  }

  private var accessibilityTitle: String {
    var parts = [laneTitle(name)]
    if !enabled { parts.append("off") } else if paused { parts.append("paused") }
    if let lane {
      if lane.failedPermanent > 0 { parts.append("\(lane.failedPermanent) failed") }
      if lane.stuck > 0 { parts.append("\(lane.stuck) stuck") }
      if model.isAlive, lane.due > 0 { parts.append("\(lane.done) of \(lane.due) boards done") }
    }
    return parts.joined(separator: ", ")
  }

  private var controls: some View {
    VStack(alignment: .leading, spacing: 6) {
      Toggle("Collect this lane", isOn: Binding(get: { enabled }, set: { model.setLane(name, "enabled", to: $0) }))
      Toggle("Hold for now", isOn: Binding(get: { paused }, set: { model.setLane(name, "paused", to: $0) }))
        .disabled(!enabled)
      if let concurrency = control?.concurrency ?? lane?.concurrency {
        Stepper(
          "Boards at once: \(concurrency)",
          value: Binding(get: { concurrency }, set: { model.setLane(name, "concurrency", to: $0) }), in: 1...64)
      }
      if let lane, !lane.inFlight.isEmpty { runningBoards(lane) }
      if let error = lane?.errors.last {
        Label(error, systemImage: "exclamationmark.circle").font(.caption2).foregroundStyle(.orange).lineLimit(2)
      }
    }
    .toggleStyle(.switch)
    .controlSize(.small)
    .font(.caption)
    .padding(.leading, 4)
  }

  private func runningBoards(_ lane: SweepStatus.Lane) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      ForEach(lane.inFlight.sorted { $0.runningSec > $1.runningSec }.prefix(6)) { board in
        HStack {
          Text(board.name).font(.caption).lineLimit(1).truncationMode(.middle)
          Spacer()
          Text(Format.duration(Double(board.runningSec))).font(.caption).foregroundStyle(.tertiary).monospacedDigit()
        }
      }
      if lane.inFlight.count > 6 { Text("and \(lane.inFlight.count - 6) more").font(.caption2).foregroundStyle(.tertiary) }
    }
  }

  private func warning(_ lane: SweepStatus.Lane) -> some View {
    Label(
      [lane.failedPermanent > 0 ? "\(lane.failedPermanent) failed" : nil, lane.stuck > 0 ? "\(lane.stuck) stuck" : nil]
        .compactMap { $0 }.joined(separator: ", "),
      systemImage: "exclamationmark.triangle.fill"
    )
    .font(.caption2)
    .foregroundStyle(.orange)
  }

  private func detail(_ lane: SweepStatus.Lane) -> String {
    var parts: [String] = []
    if lane.inFlight.count > 0 { parts.append("\(lane.inFlight.count) running") }
    if lane.requestsPerMin > 0 { parts.append("\(Format.count(lane.requestsPerMin)) req/min") }
    if lane.r429 > 0 { parts.append("\(lane.r429) rate limits") }
    return parts.joined(separator: " · ")
  }

  private func eta(_ lane: SweepStatus.Lane) -> String {
    lane.etaMin.map { "about \(Format.eta(minutes: $0)) left" } ?? "time left unknown"
  }
}
