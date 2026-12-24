import SwiftUI
import TalloSweepKit

/// The first line: what the sweep is doing and what happens next, in one sentence.
struct StatusHeader: View {
  let model: SweepModel

  var body: some View {
    let phase = model.phase
    HStack(spacing: 12) {
      Image(systemName: phase.symbol)
        .font(.title3.weight(.semibold))
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(phase.tint)
        .frame(width: 36, height: 36)
        .glassEffect(.regular.tint(phase.tint.opacity(0.25)), in: .circle)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(phase.title).font(.headline)
        Text(sentence(phase, now: model.minute))
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
    }
    .accessibilityElement(children: .combine)
  }

  /// Why the next pass waits, in the words of the schedule (Settings > Schedule).
  private func waiting(until date: Date, now: Date) -> String {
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

  private func sentence(_ phase: SweepModel.Phase, now: Date) -> String {
    switch phase {
    case .idle: "Press Start to refresh the catalogue."
    case .starting: "Launching the runner."
    case .waiting(let date): waiting(until: date, now: now)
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
      } else { "Collecting boards." }
    case .held(let reason): reason.explanation
    case .draining: "Finishing the boards in flight, then stopping."
    case .finished: "The last pass finished. Keep refreshing is off."
    case .stopped: "The last pass was stopped. Press Start to go on."
    case .unresponsive: "It has not reported for over a minute."
    case .failed(let message): message
    }
  }
}

/// The headline number: how long ago every board was last completed, and how the boards spread by age.
struct CatalogueCard: View {
  let model: SweepModel

  var body: some View {
    let now = model.minute
    VStack(alignment: .leading, spacing: 10) {
      if let freshness = model.freshness {
        ages(freshness, now: now)
      } else {
        Text("No catalogue numbers yet").font(.title3.weight(.semibold))
        Text("They appear after the first look at the boards, within a minute of a pass or a check.")
          .font(.caption).foregroundStyle(.secondary)
      }
    }
    .panel(padding: 14)
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder private func ages(_ f: Freshness, now: Date) -> some View {
    let overdue = f.isOverdue(now: now)
    HStack(alignment: .firstTextBaseline) {
      VStack(alignment: .leading, spacing: 0) {
        Text(f.oldestAge(now: now).map(Format.age) ?? "Not yet")
          .font(.system(.title, design: .rounded, weight: .semibold))
          .monospacedDigit()
          .foregroundStyle(overdue ? .orange : .primary)
          .contentTransition(.numericText())
        Text("since every board was last completed")
          .font(.caption).foregroundStyle(.secondary)
      }
      Spacer()
      if let median = f.medianAge(now: now) {
        VStack(alignment: .trailing, spacing: 0) {
          Text(Format.shortAge(median)).font(.title3.weight(.semibold)).monospacedDigit()
          Text("median").font(.caption).foregroundStyle(.secondary)
        }
        .help("Half the boards were completed in the last \(Format.age(median)).")
      }
    }
    AgeBar(buckets: f.buckets)
    AgeLegend(buckets: f.buckets)
    if overdue || f.buckets.tenDaysOrOlder > 0 {
      Label(staleWarning(f.buckets), systemImage: "exclamationmark.triangle.fill")
      .font(.caption)
      .foregroundStyle(.orange)
      .fixedSize(horizontal: false, vertical: true)
    }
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

/// Fresh, aging, at risk, stale and never, the same groups as the bar's colours.
private struct AgeLegend: View {
  let buckets: Freshness.Buckets

  var body: some View {
    let groups: [(String, Int, Color)] = [
      ("fresh", buckets.lt1d + buckets.d1to3, .green),
      ("aging", buckets.d3to7 + buckets.d7to10, .yellow),
      ("at risk", buckets.d10to14, .orange),
      ("stale", buckets.d14plus, .red),
      ("never", buckets.never, .gray),
    ]
    HStack(spacing: 12) {
      ForEach(groups.filter { $0.1 > 0 }, id: \.0) { group in
        HStack(spacing: 4) {
          Circle().fill(group.2).frame(width: 6, height: 6)
          Text("\(Format.count(group.1)) \(group.0)").font(.caption).foregroundStyle(.secondary).monospacedDigit()
        }
      }
    }
    .help("Fresh: completed in the last 3 days. Aging: 3 to 10 days. At risk: 10 to 14 days. Stale: over 14 days.")
  }
}

/// Boards by age in one bar: the right-hand end is what Tallo is about to hide.
struct AgeBar: View {
  let buckets: Freshness.Buckets

  private var parts: [(label: String, count: Int, tint: Color)] {
    [
      ("under 1 day", buckets.lt1d, .green), ("1 to 3 days", buckets.d1to3, .green.opacity(0.65)),
      ("3 to 7 days", buckets.d3to7, .yellow), ("7 to 10 days", buckets.d7to10, .yellow.opacity(0.7)),
      ("10 to 14 days", buckets.d10to14, .orange), ("over 14 days", buckets.d14plus, .red),
      ("never", buckets.never, .gray.opacity(0.6)),
    ]
  }

  var body: some View {
    let shown = parts.filter { $0.count > 0 }
    let total = max(1, shown.reduce(0) { $0 + $1.count })
    GeometryReader { geometry in
      HStack(spacing: 1.5) {
        ForEach(shown, id: \.label) { part in
          Rectangle().fill(part.tint)
            .frame(width: max(3, geometry.size.width * Double(part.count) / Double(total)))
        }
      }
      .clipShape(.capsule)
    }
    .frame(height: 8)
    .accessibilityElement()
    .accessibilityLabel("Boards by age")
    .accessibilityValue(shown.map { "\($0.count) \($0.label)" }.joined(separator: ", "))
  }
}
