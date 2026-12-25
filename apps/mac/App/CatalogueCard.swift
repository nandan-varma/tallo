import SwiftUI
import TalloSweepKit

/// The popover's hero: the freshness ring on the left, and on the right the phase, one short value line and the
/// round glass controls.
struct HeroView: View {
  @Bindable var model: SweepModel

  var body: some View {
    let phase = model.phase
    let now = model.minute
    HStack(alignment: .center, spacing: 14) {
      FreshnessRing(freshness: model.freshness, seenFailing: model.settings.seenFailing, now: now)
      VStack(alignment: .leading, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 5) {
            Image(systemName: phase.symbol)
              .font(.callout.weight(.semibold))
              .symbolRenderingMode(.hierarchical)
              .foregroundStyle(phase.tint)
            Text(phase.title)
              .font(.headline)
              .lineLimit(1)
              .minimumScaleFactor(0.85)
          }
          Text(HeroCopy.value(phase, model: model, now: now))
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.8)
        }
        .help(HeroCopy.sentence(phase, model: model, now: now))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(phase.title)
        .accessibilityValue(HeroCopy.sentence(phase, model: model, now: now))
        HeroControls(model: model)
      }
    }
  }
}

/// The freshness ring: a 92 pt circle segmented by board-age groups, with the 90th-percentile age in the centre:
/// 90% of boards were last completed within this age, so a few permanently failing boards cannot turn it red.
private struct FreshnessRing: View {
  let freshness: Freshness?
  let seenFailing: [String: Int]
  let now: Date

  /// Failing boards not yet marked as seen on their lane. Known failures stay in the lane detail and logs.
  private var newFailing: Int {
    guard let freshness else { return 0 }
    let known = freshness.lanes.reduce(0) { sum, lane in
      sum + min(lane.value.failing, seenFailing[lane.key] ?? 0)
    }
    return max(0, freshness.failing - known)
  }

  var body: some View {
    let segments = freshness.map { ageRingSegments($0.buckets) } ?? []
    let oldest = freshness?.p90Age(now: now).map(Format.shortAge) ?? "—"
    let overdue = freshness?.isOverdue(now: now) ?? false
    ZStack {
      Circle().stroke(.quaternary.opacity(0.5), lineWidth: 9)
      ForEach(segments) { segment in
        Circle()
          .trim(from: segment.from, to: segment.to)
          .stroke(segment.tint, style: StrokeStyle(lineWidth: 9, lineCap: .butt))
          .rotationEffect(.degrees(-90))
      }
      VStack(spacing: -2) {
        Text(oldest)
          .font(.system(size: 24, weight: .semibold, design: .rounded))
          .monospacedDigit()
          .contentTransition(.numericText())
          .foregroundStyle(overdue ? .orange : .primary)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
        Text("90% within").font(.caption2).foregroundStyle(.secondary)
      }
      .padding(.horizontal, 14)
    }
    .padding(5)
    .frame(width: 92, height: 92)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Catalogue age")
    .accessibilityValue(accessibilityValue())
    .help(helpText())
  }

  private func accessibilityValue() -> String {
    guard let freshness else {
      return "No catalogue numbers yet. They appear after the first look at the boards, within a minute of a pass or a check."
    }
    var parts: [String] = []
    if let age = freshness.p90Age(now: now) {
      parts.append("90% of boards completed in the last \(Format.age(age)).")
    } else if freshness.p90IsRecorded {
      parts.append("Not yet: fewer than 90% of boards have completed.")
    } else {
      parts.append("No board has completed yet.")
    }
    if let age = freshness.oldestAge(now: now) {
      parts.append("Oldest board last completed \(Format.age(age)) ago.")
    }
    if let median = freshness.medianAge(now: now) {
      parts.append("Half the boards were completed in the last \(Format.age(median)).")
    }
    if newFailing > 0 {
      parts.append("\(newFailing) new boards failed or never completed.")
    }
    let counts = ageBucketCounts(freshness.buckets).filter { $0.count > 0 }
    if !counts.isEmpty {
      parts.append("Boards: " + counts.map { "\($0.count) \($0.name)" }.joined(separator: ", ") + ".")
    }
    if freshness.buckets.d14plus > 0 || freshness.buckets.d10to14 > 0 {
      parts.append(staleWarning(freshness.buckets))
    }
    return parts.joined(separator: " ")
  }

  private func helpText() -> String {
    guard let freshness else {
      return "No catalogue numbers yet. They appear after the first look at the boards, within a minute of a pass or a check."
    }
    var lines: [String] = []
    if let age = freshness.p90Age(now: now) {
      lines.append("90% of boards were last completed in the last \(Format.age(age)).")
    } else if freshness.p90IsRecorded {
      lines.append("Not yet: fewer than 90% of boards have completed.")
    } else {
      lines.append("No board has completed yet.")
    }
    if let age = freshness.oldestAge(now: now) {
      lines.append("Oldest board: \(Format.age(age)) ago.")
    }
    if let median = freshness.medianAge(now: now) {
      lines.append("Median age: \(Format.age(median)).")
    }
    if newFailing > 0 {
      lines.append("\(newFailing) new boards failed or never completed.")
    }
    let counts = ageBucketCounts(freshness.buckets).filter { $0.count > 0 }
    if !counts.isEmpty {
      lines.append(counts.map { "\($0.name): \(Format.count($0.count))" }.joined(separator: " · "))
    }
    lines.append("Fresh: done in the last 3 days. Aging: 3 to 10 days. At risk: 10 to 14 days. Stale: over 14 days.")
    if freshness.buckets.d14plus > 0 || freshness.buckets.d10to14 > 0 {
      lines.append(staleWarning(freshness.buckets))
    }
    return lines.joined(separator: " ")
  }
}

/// Says how many boards are past 14 days and how many are getting close, in that order of urgency.
private func staleWarning(_ b: Freshness.Buckets) -> String {
  let boards = { (n: Int) in n == 1 ? "1 board" : "\(Format.count(n)) boards" }
  var parts: [String] = []
  if b.d14plus > 0 { parts.append("\(boards(b.d14plus)) last completed over 14 days ago") }
  if b.d10to14 > 0 { parts.append("\(boards(b.d10to14)) between 10 and 14 days ago") }
  return parts.joined(separator: ", ")
    + ". Tallo hides a board's postings once it goes 14 days without a listing."
}

/// The hero's short value line and the full sentence for VoiceOver and tooltips.
enum HeroCopy {
  static func sentence(_ phase: SweepModel.Phase, model: SweepModel, now: Date) -> String {
    switch phase {
    case .idle: "Press Start to refresh the catalogue."
    case .starting: "Launching the runner."
    case .waiting(let date): waiting(until: date, model: model, now: now)
    case .running:
      if let status = model.status, !status.isEstimating {
        switch status.passEta {
        case .about(let minutes): "About \(Format.eta(minutes: minutes)) left, \(Format.duration(Double(status.elapsedSec))) in."
        case .atLeast(let minutes): "At least \(Format.eta(minutes: minutes)) left, \(Format.duration(Double(status.elapsedSec))) in."
        case .done: "Finishing the last boards."
        case .unknown: "\(Format.duration(Double(status.elapsedSec))) in; time left not known yet."
        }
      } else if let status = model.status {
        "\(status.boardsDone) of \(status.boardsDue) boards; measuring the pace before estimating the time left."
      } else {
        "Collecting boards."
      }
    case .held(let reason): reason.explanation
    case .draining: "Finishing the boards in flight, then stopping."
    case .finished: "The last pass finished. Keep refreshing is off."
    case .stopped: "The last pass was stopped. Press Start to go on."
    case .unresponsive: "It has not reported for over a minute."
    case .failed(let message): message
    }
  }

  static func value(_ phase: SweepModel.Phase, model: SweepModel, now: Date) -> String {
    switch phase {
    case .idle: return "Press Start"
    case .starting: return "Launching runner"
    case .waiting(let date):
      switch model.waitReason {
      case .nothingDue: return "Nothing due"
      case nil: return model.lookError != nil ? "Look failed" : "Checking plan"
      default:
        return date.timeIntervalSince(now) > 60 ? "Next \(Format.when(date, now: now))" : "Starting now"
      }
    case .running:
      guard let status = model.status else { return "Collecting boards" }
      if status.isEstimating {
        return "\(status.boardsDone.formatted()) / \(status.boardsDue.formatted()) boards"
      }
      switch status.passEta {
      case .about(let minutes): return "~\(Format.eta(minutes: minutes)) left"
      case .atLeast(let minutes): return "≥ \(Format.eta(minutes: minutes)) left"
      case .done: return "Finishing up"
      case .unknown: return "Pace unknown"
      }
    case .held(let reason): return reason.shortValue
    case .draining: return "Finishing in-flight boards"
    case .finished: return "Auto is off"
    case .stopped: return "Last pass stopped"
    case .unresponsive: return "Not reporting"
    case .failed: return "Needs a fix"
    }
  }

  /// Why the next pass waits, in the words of the schedule (Settings > Schedule).
  static func waiting(until date: Date, model: SweepModel, now: Date) -> String {
    let at = Format.when(date, now: now)
    switch model.waitReason {
    case .cooldown: return "Resting after the last pass until \(at)."
    case .batch(let boards): return "Next pass \(at), when \(boards) boards are due."
    case .waited(let boards):
      return "Next pass \(at) for \(boards) due \(boards == 1 ? "board" : "boards"), so none waits over \(Format.hours(model.settings.maxWaitHours))."
    case .nothingDue:
      return "No board comes due in the next \(Format.hours(model.plan?.hours ?? 48)). Checking again hourly."
    case nil:
      if model.lookError != nil { return "Could not check which boards are due." }
      return "Checking which boards are due."
    }
  }
}
