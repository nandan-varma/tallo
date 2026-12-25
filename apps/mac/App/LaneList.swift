import SwiftUI
import TalloSweepKit

/// The lanes as a 2-column grid of tiles (Control Center style). Working lanes come first and stay bright; idle
/// lanes are dimmed. Tapping a tile opens the lane's detail page inside the popover.
struct LaneList: View {
  let model: SweepModel
  let openLane: (String) -> Void

  private var names: [String] {
    SweepStatus.Lane.sortedNames(
      Array(Set((model.status?.lanes.map(\.name) ?? []) + (model.freshness?.lanes.keys.map { $0 } ?? []))))
  }

  var body: some View {
    let all = names
    let working = model.isAlive
      ? all.filter { name in
        let lane = model.status?.lanes.first { $0.name == name }
        let control = model.laneControls[name]
        return (lane?.remaining ?? 0) > 0 || control?.enabled == false || control?.paused == true
      }
      : []
    let ordered = working + all.filter { !working.contains($0) }
    if !all.isEmpty {
      let unlaned = model.freshness?.unlaned ?? 0
      let note = unlaned > 0
        ? "\(unlaned) boards are on platforms no lane collects; only `tallo sync` refreshes them."
        : "Tap a lane for its controls."
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Text("Lanes").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
          if unlaned > 0 {
            Image(systemName: "info.circle").font(.caption2).foregroundStyle(.tertiary)
          }
          Spacer()
          Text(model.isAlive ? "\(working.count) / \(all.count) working" : "\(all.count)")
            .font(.caption).foregroundStyle(.tertiary).monospacedDigit()
        }
        .help(note)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Lanes")
        .accessibilityValue(
          "\(all.count) lanes." + (unlaned > 0 ? " \(unlaned) boards are on platforms no lane collects; only tallo sync refreshes them." : "")
        )
        .accessibilityAddTraits(.isHeader)
        GlassGroup(spacing: 8) {
          LazyVGrid(
            columns: [
              GridItem(.flexible(), spacing: 8),
              GridItem(.flexible(), spacing: 8),
            ], spacing: 8
          ) {
            ForEach(ordered, id: \.self) { name in
              LaneTile(data: tileData(name, isWorking: working.contains(name)), open: { openLane(name) })
            }
          }
        }
      }
    }
  }

  private func tileData(_ name: String, isWorking: Bool) -> LaneTileData {
    let control = model.laneControls[name]
    return LaneTileData(
      name: name,
      lane: model.status?.lanes.first { $0.name == name },
      fresh: model.freshness?.lanes[name],
      baseline: model.settings.seenFailing[name] ?? 0,
      enabled: control?.enabled ?? true,
      paused: control?.paused ?? false,
      isAlive: model.isAlive,
      isWorking: isWorking,
      isHeld: model.heldReason != nil,
      isEstimating: model.status?.isEstimating ?? false,
      now: model.minute)
  }
}

/// The single rule for when a lane shows its progress instead of its freshness, shared by the tile and the detail page.
private extension SweepStatus.Lane {
  func showsProgress(isAlive: Bool, enabled: Bool, paused: Bool) -> Bool {
    isAlive && enabled && !paused && due > 0 && remaining > 0
  }
}

private func laneRingTint(enabled: Bool, paused: Bool, held: Bool) -> Color {
  enabled && !paused && !held ? .green : .gray
}

/// Everything one lane tile draws, passed as a value so the tile reads no model state itself.
private struct LaneTileData {
  let name: String
  let lane: SweepStatus.Lane?
  let fresh: Freshness.LaneFreshness?
  let baseline: Int
  let enabled: Bool
  let paused: Bool
  let isAlive: Bool
  let isWorking: Bool
  let isHeld: Bool
  let isEstimating: Bool
  let now: Date

  var showsProgress: Bool {
    guard let lane else { return false }
    return lane.showsProgress(isAlive: isAlive, enabled: enabled, paused: paused)
  }
  /// The lane's 90th-percentile age: 90% of its boards completed at or after this instant.
  var freshAge: TimeInterval? {
    fresh?.p90Age(now: now)
  }
  var failing: Int { fresh?.failing ?? 0 }
  var newFailing: Int { max(0, failing - baseline) }
}

private struct LaneTile: View {
  let data: LaneTileData
  let open: () -> Void

  var body: some View {
    Button(action: open) {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 4) {
          Text(laneTitle(data.name))
            .font(.callout.weight(.semibold))
            .lineLimit(1)
            .layoutPriority(1)
          Spacer(minLength: 0)
          LaneBadges(
            lane: data.lane, enabled: data.enabled, paused: data.paused, failing: data.failing,
            baseline: data.baseline, isAlive: data.isAlive)
        }
        HStack(spacing: 6) {
          ring
          VStack(alignment: .leading, spacing: 0) {
            Text(primary)
              .font(.subheadline.weight(.semibold))
              .monospacedDigit()
              .foregroundStyle(primaryTint)
              .lineLimit(1)
            Text(caption).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
          }
        }
      }
      .padding(10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(.rect(cornerRadius: 16))
      .popoverGlass(
        tint: data.isWorking ? nil : Color.black.opacity(0.08), in: .rect(cornerRadius: 16))
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(laneTitle(data.name))
    .accessibilityValue(accessibilityValue)
    .accessibilityHint("Shows lane controls")
    .help(helpText)
  }

  @ViewBuilder private var ring: some View {
    if data.showsProgress, let lane = data.lane {
      LaneRing(
        progress: lane.progress,
        tint: laneRingTint(enabled: data.enabled, paused: data.paused, held: data.isHeld))
    } else {
      LaneRing(buckets: data.fresh?.buckets).opacity(data.isWorking ? 1 : 0.65)
    }
  }

  private var primary: String {
    if data.showsProgress, let lane = data.lane {
      return "\(lane.done.formatted()) / \(lane.due.formatted())"
    }
    return data.freshAge.map(Format.shortAge) ?? "—"
  }

  private var caption: String {
    if data.showsProgress, let lane = data.lane {
      if data.isHeld { return "Paused" }
      if !data.isEstimating, let eta = lane.etaMin { return "\(Format.eta(minutes: eta)) left" }
      return "\(lane.remaining.formatted()) left"
    }
    if data.fresh == nil { return "No data" }
    if data.freshAge == nil && data.fresh?.p90IsRecorded == true { return "not yet 90%" }
    return "90% within"
  }

  private var primaryTint: Color {
    if !data.showsProgress, let age = data.freshAge {
      if age >= 14 * 86_400 { return .red }
      if age >= Freshness.warnAfter { return .orange }
    }
    return data.isWorking ? .primary : .secondary
  }

  private var accessibilityValue: String {
    var parts: [String] = []
    if !data.enabled { parts.append("Off.") } else if data.paused { parts.append("Held.") }
    if let lane = data.lane, data.showsProgress {
      parts.append("\(lane.done) of \(lane.due) boards done.")
      if data.isHeld {
        parts.append("Pass paused.")
      } else if let eta = lane.etaMin, !data.isEstimating {
        parts.append("About \(Format.eta(minutes: eta)) left.")
      } else {
        parts.append("\(lane.remaining) boards left.")
      }
    } else if let fresh = data.fresh {
      if let age = data.freshAge {
        parts.append("90% of boards completed within \(Format.age(age)).")
      } else if fresh.p90IsRecorded {
        parts.append("Fewer than 90% of boards completed.")
      } else {
        parts.append("No board completed yet.")
      }
      if let oldest = fresh.oldestCompletedAt {
        parts.append("Oldest board completed \(Format.age(max(0, data.now.timeIntervalSince(oldest)))) ago.")
      }
      parts.append("\(fresh.total) boards.")
      if data.newFailing > 0 { parts.append("\(data.newFailing) new boards failed or never completed.") }
    }
    if let lane = data.lane {
      if data.isAlive, lane.failedPermanent > 0 || lane.stuck > 0 {
        var failures: [String] = []
        if lane.failedPermanent > 0 { failures.append("\(lane.failedPermanent) failed") }
        if lane.stuck > 0 { failures.append("\(lane.stuck) stuck") }
        parts.append(failures.joined(separator: ", ") + ".")
      }
      if !lane.inFlight.isEmpty && data.showsProgress {
        parts.append("\(lane.inFlight.count) running.")
      }
      parts.append("\(lane.requestsPerMin) requests a minute.")
      if lane.r429 > 0 { parts.append("\(lane.r429) rate limits.") }
    }
    if parts.isEmpty { parts.append("No data yet.") }
    return parts.joined(separator: " ")
  }

  private var helpText: String {
    "\(accessibilityValue) Tap for controls."
  }
}

/// Pause/held and off glyphs plus an orange count of new failures or live failed/stuck boards. Known failures the
/// owner marked as seen stay quiet on the lane page and in the logs.
private struct LaneBadges: View {
  let lane: SweepStatus.Lane?
  let enabled: Bool
  let paused: Bool
  var failing: Int = 0
  var baseline: Int = 0
  var isAlive: Bool = false

  private var liveProblems: Int {
    guard isAlive, let lane else { return 0 }
    return lane.failedPermanent + lane.stuck
  }
  private var newFailing: Int { max(0, failing - baseline) }
  private var problemCount: Int { newFailing + liveProblems }

  var body: some View {
    HStack(spacing: 4) {
      if !enabled {
        Image(systemName: "nosign")
          .font(.caption.weight(.semibold))
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(.secondary)
          .help("This lane is off")
          .accessibilityLabel("This lane is off")
      } else if paused {
        Image(systemName: "pause.fill")
          .font(.caption2.weight(.bold))
          .foregroundStyle(.secondary)
          .help("This lane is held for now")
          .accessibilityLabel("This lane is held for now")
      }
      if problemCount > 0 {
        let count = problemCount
        HStack(spacing: 2) {
          Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9, weight: .semibold))
          Text("\(count)").font(.caption2.weight(.semibold)).monospacedDigit()
        }
        .foregroundStyle(.orange)
        .padding(.horizontal, 5)
        .padding(.vertical, 1.5)
        .background(.orange.opacity(0.16), in: .capsule)
        .help(badgeHelp)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(badgeAccessibilityLabel)
        .accessibilityValue(badgeHelp)
      }
    }
  }

  private var badgeAccessibilityLabel: String {
    let count = problemCount
    return count == 1 ? "1 new board failed or needs attention" : "\(count) new boards failed or need attention"
  }

  private var badgeHelp: String {
    var parts: [String] = []
    if newFailing > 0 { parts.append("\(newFailing) new: failed, partial or never completed") }
    if isAlive, let lane {
      if lane.failedPermanent > 0 { parts.append("\(lane.failedPermanent) failed in this pass") }
      if lane.stuck > 0 { parts.append("\(lane.stuck) stuck in this pass") }
    }
    if parts.isEmpty { return "" }
    return parts.joined(separator: ", ") + ". Each is retried after a back-off: 1, 3, 6 hours, then daily."
  }
}

/// A small circular ring: progress while a lane works, or its freshness buckets when idle.
private struct LaneRing: View {
  var progress: Double?
  var tint: Color = .green
  var buckets: Freshness.Buckets?
  var size: CGFloat = 24
  var lineWidth: CGFloat = 3

  var body: some View {
    ZStack {
      if let progress {
        Circle().stroke(.quaternary.opacity(0.55), lineWidth: lineWidth)
        Circle()
          .trim(from: 0, to: max(0, min(1, progress)))
          .stroke(tint, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
          .rotationEffect(.degrees(-90))
      } else if let buckets {
        Circle().stroke(.quaternary.opacity(0.45), lineWidth: lineWidth)
        ForEach(ageRingSegments(buckets)) { segment in
          Circle()
            .trim(from: segment.from, to: segment.to)
            .stroke(segment.tint, style: StrokeStyle(lineWidth: lineWidth, lineCap: .butt))
            .rotationEffect(.degrees(-90))
        }
      } else {
        Circle().stroke(.quaternary.opacity(0.55), lineWidth: lineWidth)
      }
    }
    .padding(lineWidth / 2)
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// One lane's controls and live detail, reached by tapping its tile.
struct LaneDetailPage: View {
  let model: SweepModel
  let name: String
  let back: () -> Void
  @Environment(\.flatGlassRendering) private var flat

  private var control: ControlFile.LaneControl? { model.laneControls[name] }
  private var enabled: Bool { control?.enabled ?? true }
  private var paused: Bool { control?.paused ?? false }
  private var lane: SweepStatus.Lane? { model.status?.lanes.first { $0.name == name } }
  private var fresh: Freshness.LaneFreshness? { model.freshness?.lanes[name] }
  private var baseline: Int { model.settings.seenFailing[name] ?? 0 }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      SubpageHeader(title: laneTitle(name), back: back) {
        LaneBadges(
          lane: lane, enabled: enabled, paused: paused, failing: fresh?.failing ?? 0, baseline: baseline,
          isAlive: model.isAlive)
      }
      summary
      controls
      if let lane, !lane.inFlight.isEmpty {
        inFlight(lane)
      }
      if model.isAlive, let error = lane?.errors.last {
        errorRow(error)
      }
    }
  }

  private var showsProgress: Bool {
    guard let lane else { return false }
    return lane.showsProgress(isAlive: model.isAlive, enabled: enabled, paused: paused)
  }

  private var summary: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        if showsProgress, let lane {
          LaneRing(
            progress: lane.progress,
            tint: laneRingTint(enabled: enabled, paused: paused, held: model.heldReason != nil),
            size: 44, lineWidth: 4)
        } else {
          LaneRing(buckets: fresh?.buckets, size: 44, lineWidth: 4)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(summaryPrimary).font(.title3.weight(.semibold)).monospacedDigit().lineLimit(1)
          Text(summaryCaption).font(.caption).foregroundStyle(.secondary).lineLimit(2)
        }
        Spacer(minLength: 0)
      }
      .accessibilityElement(children: .combine)
      if let lane {
        HStack(alignment: .top, spacing: 8) {
          Metric(
            symbol: "bolt", value: Format.count(lane.requestsPerMin), caption: "req/min",
            accessibilityCaption: "Requests per minute")
          Metric(
            symbol: "exclamationmark.triangle", value: "\(lane.r429)", caption: "rate limits",
            accessibilityCaption: "Rate limits")
          Metric(
            symbol: "arrow.triangle.2.circlepath", value: "\(lane.inFlight.count)", caption: "running",
            accessibilityCaption: "Boards running")
        }
      }
      if let fresh, fresh.failing > 0 {
        failingRow(fresh.failing)
      }
    }
    .panel()
  }

  /// Failing boards are a quiet fact, not a warning: known ones show their count, new ones offer to be marked seen.
  private func failingRow(_ failing: Int) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 4) {
      Text(failing == 1 ? "1 board failing" : "\(failing) boards failing")
        .font(.caption)
        .foregroundStyle(.secondary)
      if failing > baseline {
        Text("·").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
        Button("Mark as Seen") { model.markLaneSeen(name) }
          .buttonStyle(.plain)
          .font(.caption)
          .foregroundStyle(.secondary)
          .help("Only failures above this count will be marked new")
      }
    }
  }

  private var summaryPrimary: String {
    if showsProgress, let lane {
      return "\(lane.done.formatted()) / \(lane.due.formatted())"
    }
    if let age = fresh?.p90Age(now: model.minute) {
      return Format.shortAge(age)
    }
    return "—"
  }

  private var summaryCaption: String {
    if showsProgress, let lane {
      if model.heldReason != nil { return "boards done · paused" }
      if let eta = lane.etaMin, !(model.status?.isEstimating ?? false) {
        return "boards done · about \(Format.eta(minutes: eta)) left"
      }
      return "boards done · \(lane.remaining.formatted()) left"
    }
    if let fresh {
      if let age = fresh.p90Age(now: model.minute) {
        return "90% of \(Format.count(fresh.total)) boards within \(Format.age(age))"
      } else if fresh.p90IsRecorded {
        return "\(Format.count(fresh.total)) boards · fewer than 90% completed"
      } else {
        return "\(Format.count(fresh.total)) boards · none completed yet"
      }
    }
    return "No catalogue data for this lane yet"
  }

  private var controls: some View {
    let concurrency = control?.concurrency ?? lane?.concurrency
    return VStack(alignment: .leading, spacing: 0) {
      Toggle(isOn: Binding(get: { enabled }, set: { model.setLane(name, "enabled", to: $0) })) {
        Label("Collect this lane", systemImage: "tray.and.arrow.down").font(.callout)
      }
      .toggleStyle(PopoverSwitchToggleStyle())
      .padding(.vertical, 7)
      Divider()
      Toggle(isOn: Binding(get: { paused }, set: { model.setLane(name, "paused", to: $0) })) {
        Label("Hold for now", systemImage: "pause.fill").font(.callout)
      }
      .toggleStyle(PopoverSwitchToggleStyle())
      .disabled(!enabled)
      .padding(.vertical, 7)
      if let concurrency {
        Divider()
        if flat {
          drawnStepper(concurrency)
        } else {
          Stepper(
            "Boards at once: \(concurrency)",
            value: Binding(
              get: { control?.concurrency ?? lane?.concurrency ?? concurrency },
              set: { model.setLane(name, "concurrency", to: $0) }),
            in: 1...64
          )
          .controlSize(.small)
          .padding(.vertical, 7)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 4)
    .panel(padding: 0)
  }

  private func drawnStepper(_ concurrency: Int) -> some View {
    HStack(spacing: 8) {
      Label("Boards at once", systemImage: "square.grid.2x2").font(.callout)
      Spacer()
      HStack(spacing: 4) {
        stepButton(symbol: "minus", label: "Decrease boards at once", help: "Fewer boards at once", disabled: concurrency <= 1) {
          model.setLane(name, "concurrency", to: max(1, concurrency - 1))
        }
        Text("\(concurrency)")
          .font(.callout.weight(.semibold))
          .monospacedDigit()
          .frame(minWidth: 26)
        stepButton(symbol: "plus", label: "Increase boards at once", help: "More boards at once", disabled: concurrency >= 64) {
          model.setLane(name, "concurrency", to: min(64, concurrency + 1))
        }
      }
    }
    .padding(.vertical, 7)
  }

  private func stepButton(
    symbol: String, label: String, help: String, disabled: Bool, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.caption.weight(.bold))
        .frame(width: 22, height: 22)
        .contentShape(.circle)
        .background(.quaternary.opacity(0.55), in: .circle)
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .help(help)
    .accessibilityLabel(label)
  }

  private func inFlight(_ lane: SweepStatus.Lane) -> some View {
    let boards = lane.inFlight.sorted { $0.runningSec > $1.runningSec }
    return VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline) {
        Text("In flight").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
        Spacer()
        Text("\(lane.inFlight.count)").font(.caption).foregroundStyle(.tertiary).monospacedDigit()
      }
      .accessibilityAddTraits(.isHeader)
      VStack(spacing: 6) {
        ForEach(boards.prefix(6)) { board in
          HStack(spacing: 8) {
            Text(board.name)
              .font(.callout)
              .lineLimit(1)
              .truncationMode(.middle)
            Spacer(minLength: 4)
            Text(Format.duration(Double(board.runningSec)))
              .font(.callout)
              .monospacedDigit()
              .foregroundStyle(.secondary)
          }
          .accessibilityElement(children: .combine)
          .accessibilityLabel("\(board.name), \(Format.duration(Double(board.runningSec))) running")
        }
        if lane.inFlight.count > 6 {
          Text("and \(lane.inFlight.count - 6) more").font(.caption).foregroundStyle(.tertiary)
        }
      }
    }
    .panel()
  }

  private func errorRow(_ error: String) -> some View {
    HStack(alignment: .top, spacing: 8) {
      Image(systemName: "exclamationmark.triangle")
        .font(.caption)
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(.secondary)
      Text(error)
        .font(.callout)
        .foregroundStyle(.secondary)
        .lineLimit(4)
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
    .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: 16))
    .help(error)
    .accessibilityElement(children: .combine)
  }
}
