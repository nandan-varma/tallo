import SwiftUI
import TalloSweepKit

extension SweepStatus {
  /// Too early in the pass for a time left worth showing: the runner's rates rest on a minute of a few boards (a
  /// lane that finished one Workday board in its first minute would claim 30 hours).
  var isEstimating: Bool { elapsedSec < 10 * 60 }
}

/// This pass while one runs (boards, time left, rows against the budget); between passes, the next one and the last.
struct PassCard: View {
  let model: SweepModel

  var body: some View {
    if model.isAlive, let status = model.status {
      running(status)
    } else if let freshness = model.freshness {
      between(freshness)
    }
  }

  private func running(_ status: SweepStatus) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      SectionHeader(title: "This pass", trailing: "\(status.boardsDone) of \(status.boardsDue) boards")
      ProgressView(value: status.overallProgress)
        .progressViewStyle(.linear)
        .tint(model.heldReason == nil ? .green : .gray)
        .accessibilityLabel("Pass progress")
      HStack(alignment: .top) {
        Stat(value: status.isEstimating ? "measuring" : eta(status.passEta), caption: "time left")
        Stat(value: "\(max(0, status.boardsDue - status.boardsDone - status.boardsFailed))", caption: "boards left")
        Stat(value: Format.count(status.requestsPerMinute), caption: "requests a min")
      }
      if status.boardsFailed > 0 || status.boardsStuck > 0 {
        Label(
          [
            status.boardsFailed > 0 ? "\(status.boardsFailed) failed" : nil,
            status.boardsStuck > 0 ? "\(status.boardsStuck) stuck" : nil,
          ].compactMap { $0 }.joined(separator: ", ") + ". Each is retried after a back-off: 1, 3, 6 hours, then daily.",
          systemImage: "exclamationmark.triangle"
        )
        .font(.caption).foregroundStyle(.orange)
      }
      VStack(alignment: .leading, spacing: 3) {
        HStack {
          Text("Rows written").font(.caption).foregroundStyle(.secondary)
          Spacer()
          Text("\(Format.count(status.cost.rowsWritten)) of \(Format.count(status.cost.budget))")
            .font(.caption).monospacedDigit().foregroundStyle(.secondary)
        }
        ProgressView(value: status.cost.budgetFraction)
          .progressViewStyle(.linear)
          .tint(status.cost.budgetFraction > 0.8 ? .orange : .accentColor)
          .controlSize(.small)
          .accessibilityLabel("Row budget used")
      }
      .help("The most database rows one pass may write. At the budget every lane holds; raise it in Settings.")
    }
    .panel()
  }

  private func between(_ f: Freshness) -> some View {
    let estimate = NextPassEstimate(boards: plannedBoards ?? f.dueNow, last: model.lastPass)
    return VStack(alignment: .leading, spacing: 8) {
      SectionHeader(title: "Next pass", trailing: model.plan.map { "due now: \(Format.count($0.dueNow(lanes: model.batching.lanes)))" })
      HStack(alignment: .top) {
        Stat(value: starts, caption: "starts")
        Stat(value: estimate.boards == 0 ? "none" : Format.count(estimate.boards), caption: "boards")
        Stat(value: estimate.duration.map { "~\(Format.shortAge($0))" } ?? "—", caption: "takes")
      }
      if let last = model.lastPass {
        Text(
          "Last pass: \(last.done) boards in \(Format.age(last.duration)), ended \(Format.age(model.minute.timeIntervalSince(last.endedAt))) ago."
        )
        .font(.caption).foregroundStyle(.secondary)
      }
    }
    .panel()
  }

  /// Boards the planned pass would take, from the plan; nil without one.
  private var plannedBoards: Int? {
    switch model.waitReason {
    case .batch(let boards), .waited(let boards): boards
    case .nothingDue: 0
    case .cooldown, nil: model.plan?.dueNow(lanes: model.batching.lanes)
    }
  }

  private var starts: String {
    switch model.phase {
    case .waiting(let date):
      if model.waitReason == .nothingDue { return "not soon" }
      if model.waitReason == nil { return "checking" }
      let left = date.timeIntervalSince(model.minute)
      return left > 60 ? Format.when(date, now: model.minute) : "now"
    case .held(.user): return "on Resume"
    case .held: return "when clear"
    case .failed: return "after a fix"
    default: return model.settings.keepRefreshing ? "soon" : "on Start"
    }
  }

  private func eta(_ eta: PassEta) -> String {
    switch eta {
    case .done: "none"
    case .unknown: "unknown"
    case .about(let minutes): "~\(Format.eta(minutes: minutes))"
    case .atLeast(let minutes): "≥ \(Format.eta(minutes: minutes))"
    }
  }
}
