import SwiftUI
import TalloSweepKit

/// The headline: how long ago the whole catalogue was last completed, and what the sweep is doing about it.
struct CatalogueCard: View {
  let model: SweepModel

  var body: some View {
    let phase = model.phase
    TimelineView(.periodic(from: .now, by: 30)) { context in
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Label(phase.title, systemImage: phase.symbol)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(phase.tint)
          Spacer()
        }
        if let freshness = model.freshness {
          ages(freshness, now: context.date)
        } else {
          Text("No catalogue numbers yet").font(.title3.weight(.semibold))
          Text("They appear after the first look at the boards.").font(.caption).foregroundStyle(.secondary)
        }
        Text(subtitle(phase, now: context.date))
          .font(.callout)
          .foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .glassEffect(.regular.tint(phase.tint.opacity(0.14)), in: .rect(cornerRadius: 24))
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder private func ages(_ f: Freshness, now: Date) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text("Whole catalogue last completed").font(.caption).foregroundStyle(.secondary)
      if let age = f.oldestAge(now: now) {
        Text("\(Format.age(age)) ago")
          .font(.system(size: 32, weight: .semibold, design: .rounded))
          .monospacedDigit()
          .foregroundStyle(f.isOverdue(now: now) ? .orange : .primary)
      } else {
        Text("Not yet").font(.system(size: 32, weight: .semibold, design: .rounded))
      }
    }
    VStack(alignment: .leading, spacing: 4) {
      if let median = f.medianAge(now: now) {
        Text("Half the boards were completed in the last \(Format.age(median))")
          .font(.caption).foregroundStyle(.secondary)
      }
      if f.buckets.tenDaysOrOlder > 0 || f.isOverdue(now: now) {
        Label(
          "\(f.buckets.tenDaysOrOlder) \(f.buckets.tenDaysOrOlder == 1 ? "board is" : "boards are") older than 10 days",
          systemImage: "exclamationmark.triangle.fill"
        )
        .font(.caption.weight(.medium))
        .foregroundStyle(.orange)
        Text("Tallo hides a board's postings after 14 days.").font(.caption2).foregroundStyle(.tertiary)
      } else {
        Text("No board is older than 10 days.").font(.caption).foregroundStyle(.secondary)
      }
      if f.buckets.never > 0 {
        Text("\(f.buckets.never) boards have never completed.").font(.caption).foregroundStyle(.secondary)
      }
    }
    AgeBar(buckets: f.buckets)
    if f.unlaned > 0 {
      Text("\(f.unlaned) boards are on platforms no lane collects; only `tallo sync` refreshes them.")
        .font(.caption2).foregroundStyle(.tertiary)
    }
  }

  private func subtitle(_ phase: SweepModel.Phase, now: Date) -> String {
    switch phase {
    case .idle: "Press Refresh now to start."
    case .starting: "Launching the runner."
    case .waiting(let date):
      date > now ? "Next pass in \(Format.age(date.timeIntervalSince(now)))." : "Starting the next pass."
    case .running:
      if let status = model.status {
        "\(Format.duration(Double(status.elapsedSec))) into this pass"
      } else { "Refreshing." }
    case .held(let reason): reason.explanation
    case .draining: "Finishing the boards in flight, then exiting."
    case .finished: "The last pass finished. Keep refreshing is off."
    case .stopped: "The last pass was stopped."
    case .unresponsive: "It has not updated its status for a while."
    case .failed(let message): message
    }
  }
}

/// Boards by age in one bar: the right-hand end is what Tallo is about to hide.
struct AgeBar: View {
  let buckets: Freshness.Buckets

  private var parts: [(label: String, count: Int, tint: Color)] {
    [
      ("under 1 day", buckets.lt1d, .green), ("1 to 3 days", buckets.d1to3, .green.opacity(0.7)),
      ("3 to 7 days", buckets.d3to7, .yellow), ("7 to 10 days", buckets.d7to10, .orange.opacity(0.8)),
      ("10 to 14 days", buckets.d10to14, .orange), ("over 14 days", buckets.d14plus, .red),
      ("never", buckets.never, .gray),
    ]
  }

  var body: some View {
    let total = max(1, parts.reduce(0) { $0 + $1.count })
    GeometryReader { geometry in
      HStack(spacing: 1) {
        ForEach(parts.filter { $0.count > 0 }, id: \.label) { part in
          Rectangle().fill(part.tint)
            .frame(width: max(2, geometry.size.width * Double(part.count) / Double(total)))
        }
      }
      .clipShape(.capsule)
    }
    .frame(height: 6)
    .accessibilityElement()
    .accessibilityLabel("Boards by age")
    .accessibilityValue(parts.filter { $0.count > 0 }.map { "\($0.count) \($0.label)" }.joined(separator: ", "))
  }
}
