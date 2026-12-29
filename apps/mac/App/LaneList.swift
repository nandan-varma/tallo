import SwiftUI
import TalloSweepKit

/// The lanes as one grouped list. Lanes that want a look stay open (working, held or off, overdue, or with new
/// failures); the rest fold into one row with their combined freshness, and the fold is remembered. A row opens the
/// lane's page inside the popover.
struct LaneList: View {
  let model: SweepModel
  let openLane: (String) -> Void
  @AppStorage("lanes.restExpanded") private var restExpanded = false
  /// This copy of the list is on screen (the menu-bar window stays alive when closed; the dashboard has its own).
  @Environment(\.popoverOnScreen) private var onScreen
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var names: [String] {
    SweepStatus.Lane.sortedNames(
      Array(Set((model.status?.lanes.map(\.name) ?? []) + (model.freshness?.lanes.keys.map { $0 } ?? []))))
  }

  var body: some View {
    let rows = names.map(rowData)
    // Working lanes first, then the rest of the open ones, each group in the lanes' usual order.
    let open = rows.filter(\.showsProgress) + rows.filter { $0.wantsLook && !$0.showsProgress }
    let rest = rows.filter { !$0.wantsLook }
    if !rows.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        header(rows: rows)
        VStack(spacing: 0) {
          ForEach(Array(open.enumerated()), id: \.element.name) { index, row in
            LaneRow(data: row, showsDivider: index > 0) { openLane(row.name) }
          }
          if !rest.isEmpty {
            FoldRow(rows: rest, expanded: restExpanded, showsDivider: !open.isEmpty) {
              withAnimation(reduceMotion ? nil : .smooth(duration: 0.28)) { restExpanded.toggle() }
            }
            if restExpanded {
              ForEach(rest, id: \.name) { row in
                LaneRow(data: row, showsDivider: true, inset: true) { openLane(row.name) }
                  .transition(.opacity.combined(with: .offset(y: -6)))
              }
            }
          }
        }
        .padding(4)
        .popoverGlass(interactive: false, in: .rect(cornerRadius: 16))
      }
      .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: open.map(\.name))
    }
  }

  private func header(rows: [LaneRowData]) -> some View {
    let unlaned = model.freshness?.unlaned ?? 0
    let working = rows.filter(\.showsProgress).count
    let held = model.heldReason != nil
    return HStack(alignment: .firstTextBaseline, spacing: 6) {
      Text("Lanes").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
      if unlaned > 0 {
        Image(systemName: "info.circle").font(.caption2).foregroundStyle(.tertiary)
      }
      Spacer()
      Text(working > 0 ? "\(working) of \(rows.count) \(held ? "paused" : "working")" : "\(rows.count) lanes")
        .font(.caption).foregroundStyle(.tertiary).monospacedDigit()
        .contentTransition(.numericText(value: Double(working)))
    }
    .help(
      unlaned > 0
        ? "\(unlaned) boards are on platforms no lane collects; only `tallo sync` refreshes them."
        : "Select a lane for its controls.")
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Lanes")
    .accessibilityValue(
      "\(rows.count) lanes, \(working) \(held ? "paused" : "working")."
        + (unlaned > 0 ? " \(unlaned) boards are on platforms no lane collects; only tallo sync refreshes them." : ""))
    .accessibilityAddTraits(.isHeader)
  }

  private func rowData(_ name: String) -> LaneRowData {
    let control = model.laneControls[name]
    return LaneRowData(
      name: name,
      lane: model.status?.lanes.first { $0.name == name },
      fresh: model.freshness?.lanes[name],
      baseline: model.settings.seenFailing[name] ?? 0,
      enabled: control?.enabled ?? true,
      paused: control?.paused ?? false,
      isAlive: model.isAlive,
      isHeld: model.heldReason != nil,
      isEstimating: model.status?.isEstimating ?? false,
      isVisible: onScreen,
      now: model.minute)
  }
}

/// The single rule for when a lane shows its progress instead of its freshness, shared by the row and the detail page.
private extension SweepStatus.Lane {
  func showsProgress(isAlive: Bool, enabled: Bool, paused: Bool) -> Bool {
    isAlive && enabled && !paused && due > 0 && remaining > 0
  }
}

private func laneRingTint(enabled: Bool, paused: Bool, held: Bool) -> Color {
  enabled && !paused && !held ? .green : .gray
}

/// A lane's failing boards, one rule for its row and its page. The count is the catalogue's failing boards, or this
/// pass's failed and stuck ones when those are ahead of the catalogue file. Orange means catalogue failures above the
/// count the owner marked seen (the same number Mark as Seen records); live pass failures alone stay grey.
struct LaneFailures {
  let catalogue: Int
  let live: Int
  let baseline: Int

  init(fresh: Freshness.LaneFreshness?, lane: SweepStatus.Lane?, isAlive: Bool, baseline: Int) {
    catalogue = fresh?.failing ?? 0
    live = isAlive ? (lane.map { $0.failedPermanent + $0.stuck } ?? 0) : 0
    self.baseline = baseline
  }

  var count: Int { max(catalogue, live) }
  var unseen: Int { max(0, catalogue - baseline) }
}

/// Tint for a freshness age: orange from the 10-day warning line, red past the 14-day hide line.
private func ageTint(_ age: TimeInterval?) -> Color? {
  guard let age else { return nil }
  if age >= 14 * 86_400 { return .red }
  if age >= Freshness.warnAfter { return .orange }
  return nil
}

/// Everything one lane row draws, passed as a value so the row reads no model state itself.
private struct LaneRowData {
  let name: String
  let lane: SweepStatus.Lane?
  let fresh: Freshness.LaneFreshness?
  let baseline: Int
  let enabled: Bool
  let paused: Bool
  let isAlive: Bool
  let isHeld: Bool
  let isEstimating: Bool
  /// The popover is on screen: only then does anything loop.
  let isVisible: Bool
  let now: Date

  var showsProgress: Bool {
    lane?.showsProgress(isAlive: isAlive, enabled: enabled, paused: paused) ?? false
  }
  var failures: LaneFailures { LaneFailures(fresh: fresh, lane: lane, isAlive: isAlive, baseline: baseline) }
  var failing: Int { failures.count }
  var newFailing: Int { failures.unseen }
  /// The age that decides overdue: the 90th percentile, or the oldest board when too many never completed for one.
  var overdueAge: TimeInterval? { fresh?.p90Age(now: now) ?? fresh?.oldestAge(now: now) }
  var today: Double? { fresh?.buckets.todayFraction }
  /// Boards exist but none has ever completed.
  private var neverCompleted: Bool { (fresh?.total ?? 0) > 0 && fresh?.oldestCompletedAt == nil }
  /// Stays out of the fold: working, set by hand, past the warning line, never completed, or with failures not yet
  /// marked seen.
  var wantsLook: Bool {
    showsProgress || !enabled || paused || ageTint(overdueAge) != nil || neverCompleted || newFailing > 0
  }
}

/// Hover and press feedback for a full-width row, the way a native list highlights.
private struct RowButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    RowBody(configuration: configuration)
  }

  private struct RowBody: View {
    let configuration: ButtonStyleConfiguration
    @State private var hovering = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
      configuration.label
        .contentShape(.rect(cornerRadius: 12))
        .background {
          RoundedRectangle(cornerRadius: 12)
            .fill(.primary.opacity(configuration.isPressed ? 0.10 : hovering ? 0.06 : 0))
        }
        .onHover { hovering = $0 }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovering)
    }
  }
}

private struct LaneRow: View {
  let data: LaneRowData
  var showsDivider = false
  /// Rows inside the fold sit a little in, under the fold's chevron.
  var inset = false
  let open: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(spacing: 0) {
      if showsDivider { Divider().padding(.horizontal, 8).opacity(0.6) }
      Button(action: open) {
        VStack(alignment: .leading, spacing: 6) {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(laneTitle(data.name))
              .font(.callout.weight(.medium))
              .foregroundStyle(data.enabled ? .primary : .secondary)
              .lineLimit(1)
              .layoutPriority(1)
            stateGlyph
            Spacer(minLength: 4)
            if data.failing > 0 { failures }
            trailing
          }
          bar
        }
        .padding(.leading, inset ? 26 : 10)
        .padding(.trailing, 10)
        .padding(.vertical, 8)
      }
      .buttonStyle(RowButtonStyle())
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(laneTitle(data.name))
    .accessibilityValue(accessibilityValue)
    .accessibilityHint("Shows lane controls")
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { open() }
    .help(accessibilityValue)
  }

  @ViewBuilder private var stateGlyph: some View {
    if !data.enabled {
      Image(systemName: "nosign").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
    } else if data.paused {
      Image(systemName: "pause.fill").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
    }
  }

  /// Known failures are a quiet grey count; only failures not yet marked seen turn orange.
  private var failures: some View {
    HStack(spacing: 2) {
      Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9, weight: .semibold))
      Text(data.failing.formatted()).font(.caption.weight(.medium)).monospacedDigit()
    }
    .foregroundStyle(data.newFailing > 0 ? AnyShapeStyle(.orange) : AnyShapeStyle(.tertiary))
    .fixedSize()
  }

  @ViewBuilder private var trailing: some View {
    if data.showsProgress, let lane = data.lane {
      HStack(alignment: .firstTextBaseline, spacing: 4) {
        Text(progressText(lane))
          .foregroundStyle(data.isHeld ? .secondary : .primary)
          .contentTransition(.numericText(value: Double(lane.done)))
        if let eta = etaText(lane) {
          Text(eta).foregroundStyle(.secondary)
        }
      }
      .font(.callout)
      .monospacedDigit()
      .lineLimit(1)
      .fixedSize()
      .animation(reduceMotion ? nil : .smooth, value: lane.done)
    } else {
      Text(data.today.map { "\(Format.percent($0)) today" } ?? "No data")
        .font(.callout)
        .monospacedDigit()
        .foregroundStyle(ageTint(data.overdueAge).map(AnyShapeStyle.init) ?? AnyShapeStyle(.secondary))
        .contentTransition(.numericText(value: data.today ?? 0))
        .lineLimit(1)
        .fixedSize()
        .animation(reduceMotion ? nil : .smooth, value: data.today)
    }
  }

  @ViewBuilder private var bar: some View {
    if data.showsProgress, let lane = data.lane, lane.due == 1, !lane.inFlight.isEmpty {
      // One board has no fraction to show: a moving bar says it is at work.
      IndeterminateBar(
        tint: laneRingTint(enabled: data.enabled, paused: data.paused, held: data.isHeld),
        moving: !data.isHeld && data.isVisible)
    } else if data.showsProgress, let lane = data.lane {
      CapsuleProgress(
        value: lane.progress,
        tint: laneRingTint(enabled: data.enabled, paused: data.paused, held: data.isHeld), height: 4)
    } else if let buckets = data.fresh?.buckets {
      AgeBar(buckets: buckets).opacity(0.85)
    }
  }

  /// A one-board lane says how long that board has run; a bigger one counts boards.
  private func progressText(_ lane: SweepStatus.Lane) -> String {
    if lane.due == 1, let board = lane.inFlight.first, !data.isHeld {
      return "running \(Format.duration(Double(board.runningSec)))"
    }
    return "\(lane.done.formatted()) / \(lane.due.formatted())"
  }

  /// Held passes say so once, in the hero; the rows just go grey.
  private func etaText(_ lane: SweepStatus.Lane) -> String? {
    guard !data.isHeld, lane.due > 1, !data.isEstimating, let eta = lane.etaMin else { return nil }
    return Format.eta(minutes: eta)
  }

  private var accessibilityValue: String {
    var parts: [String] = []
    if !data.enabled { parts.append("Off.") } else if data.paused { parts.append("Held.") }
    if data.showsProgress, let lane = data.lane {
      parts.append("\(lane.done) of \(lane.due) boards done.")
      if data.isHeld {
        parts.append("Pass paused.")
      } else if let eta = lane.etaMin, !data.isEstimating {
        parts.append("About \(Format.eta(minutes: eta)) left.")
      }
      if !lane.inFlight.isEmpty { parts.append("\(lane.inFlight.count) running.") }
    } else if let fresh = data.fresh {
      if let today = data.today {
        parts.append("\(Format.percent(today)) of \(fresh.total) boards updated in the last 24 hours.")
      }
      if let oldest = fresh.oldestAge(now: data.now) {
        parts.append("Oldest board \(Format.age(oldest)) ago.")
      }
    } else {
      parts.append("No data yet.")
    }
    if data.failing > 0 {
      parts.append(
        data.newFailing > 0
          ? "\(data.failing) failing, \(data.newFailing) not yet seen."
          : "\(data.failing) failing, all seen before.")
    }
    if let lane = data.lane, lane.r429 > 0 { parts.append("\(lane.r429) rate limits.") }
    return parts.joined(separator: " ")
  }
}

/// The folded lanes as one row: how many, and how fresh they are together.
private struct FoldRow: View {
  let rows: [LaneRowData]
  let expanded: Bool
  let showsDivider: Bool
  let toggle: () -> Void

  var body: some View {
    let buckets = rows.reduce(into: Freshness.Buckets()) { sum, row in
      guard let b = row.fresh?.buckets else { return }
      sum.lt1d += b.lt1d
      sum.d1to3 += b.d1to3
      sum.d3to7 += b.d3to7
      sum.d7to10 += b.d7to10
      sum.d10to14 += b.d10to14
      sum.d14plus += b.d14plus
      sum.never += b.never
    }
    let failing = rows.reduce(0) { $0 + $1.failing }
    VStack(spacing: 0) {
      if showsDivider { Divider().padding(.horizontal, 8).opacity(0.6) }
      Button(action: toggle) {
        HStack(spacing: 8) {
          Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .rotationEffect(.degrees(expanded ? 90 : 0))
            .frame(width: 10)
          Text(rows.count == 1 ? "1 more lane" : "\(rows.count) more lanes")
            .font(.callout.weight(.medium))
          Spacer(minLength: 4)
          if failing > 0 {
            HStack(spacing: 2) {
              Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9, weight: .semibold))
              Text(failing.formatted()).font(.caption.weight(.medium)).monospacedDigit()
            }
            .foregroundStyle(.tertiary)
            .fixedSize()
          }
          if let today = buckets.todayFraction {
            Text("\(Format.percent(today)) today")
              .font(.callout)
              .monospacedDigit()
              .foregroundStyle(.secondary)
              .contentTransition(.numericText(value: today))
              .fixedSize()
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
      }
      .buttonStyle(RowButtonStyle())
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(rows.count == 1 ? "1 more lane" : "\(rows.count) more lanes")
    .accessibilityValue(
      (expanded ? "Expanded. " : "Collapsed. ")
        + (buckets.todayFraction.map { "\(Format.percent($0)) of their boards updated today." } ?? ""))
    .accessibilityAddTraits(.isButton)
    .accessibilityAction { toggle() }
    .help(expanded ? "Fold these lanes" : rows.map { laneTitle($0.name) }.joined(separator: ", "))
  }
}

/// Pause/held and off glyphs plus the lane's failing count (`LaneFailures`): orange while some are unseen, grey once
/// seen.
private struct LaneBadges: View {
  let lane: SweepStatus.Lane?
  let enabled: Bool
  let paused: Bool
  let failures: LaneFailures

  private var liveProblems: Int { failures.live }
  private var newFailing: Int { failures.unseen }
  private var problemCount: Int { failures.count }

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
        .foregroundStyle(newFailing > 0 ? Color.orange : Color.secondary)
        .padding(.horizontal, 5)
        .padding(.vertical, 1.5)
        .background((newFailing > 0 ? Color.orange : Color.secondary).opacity(0.16), in: .capsule)
        .fixedSize()
        .help(badgeHelp)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(badgeAccessibilityLabel)
        .accessibilityValue(badgeHelp)
      }
    }
  }

  private var badgeAccessibilityLabel: String {
    let count = problemCount
    return count == 1 ? "1 board failing" : "\(count) boards failing"
  }

  private var badgeHelp: String {
    var parts: [String] = []
    if newFailing > 0 { parts.append("\(newFailing) not yet seen: failed, partial or never completed") }
    if liveProblems > 0, let lane {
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

/// One lane's controls and live detail, reached from its row.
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
          lane: lane, enabled: enabled, paused: paused,
          failures: LaneFailures(fresh: fresh, lane: lane, isAlive: model.isAlive, baseline: baseline))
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
    if let today = fresh?.buckets.todayFraction {
      return "\(Format.percent(today)) fresh today"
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
      if let oldest = fresh.oldestAge(now: model.minute) {
        return "of \(Format.count(fresh.total)) boards · oldest \(Format.age(oldest)) ago"
      }
      return "of \(Format.count(fresh.total)) boards · none completed yet"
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
