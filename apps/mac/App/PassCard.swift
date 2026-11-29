import SwiftUI
import TalloSweepKit

/// This pass while one runs (boards, time left, rows against the budget); between passes, the last one and the next.
struct PassCard: View {
  let model: SweepModel

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if model.isAlive, let status = model.status {
        running(status)
      } else if let freshness = model.freshness {
        between(freshness)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder private func running(_ status: SweepStatus) -> some View {
    SectionHeader(title: "This pass", trailing: "\(status.boardsDone) of \(status.boardsDue) boards")
    ProgressView(value: status.overallProgress).progressViewStyle(.linear).tint(.green)
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
      row("Left", "\(max(0, status.boardsDue - status.boardsDone - status.boardsFailed)) boards")
      row("Time left", eta(status.passEta))
      if status.boardsFailed > 0 || status.boardsStuck > 0 {
        row("Failed", "\(status.boardsFailed) failed, \(status.boardsStuck) stuck")
      }
      row("Rows written", "\(Format.count(status.cost.rowsWritten)) of \(Format.count(status.cost.budget))")
    }
    ProgressView(value: status.cost.budgetFraction)
      .progressViewStyle(.linear)
      .tint(status.cost.budgetFraction > 0.8 ? .orange : .green)
      .accessibilityLabel("Row budget used")
    Text("\(Format.count(status.requestsPerMinute)) requests a minute · \(status.rate429) rate limits")
      .font(.caption2).foregroundStyle(.tertiary)
  }

  @ViewBuilder private func between(_ f: Freshness) -> some View {
    let estimate = NextPassEstimate(freshness: f, last: model.lastPass)
    SectionHeader(title: "Next pass")
    Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
      row("Boards due", estimate.boards == 0 ? "none" : "up to \(estimate.boards)")
      if let seconds = estimate.duration { row("Time", "about \(Format.age(seconds))") }
      if let last = model.lastPass {
        row("Last pass", "\(last.done) boards in \(Format.age(last.duration)), \(Format.age(Date.now.timeIntervalSince(last.endedAt))) ago")
      }
    }
  }

  private func row(_ title: String, _ value: String) -> some View {
    GridRow {
      Text(title).font(.caption).foregroundStyle(.secondary)
      Text(value).font(.callout).monospacedDigit()
    }
  }

  private func eta(_ eta: PassEta) -> String {
    switch eta {
    case .done: "nothing left"
    case .unknown: "unknown"
    case .about(let minutes): "about \(Format.eta(minutes: minutes))"
    case .atLeast(let minutes): "at least \(Format.eta(minutes: minutes))"
    }
  }
}
