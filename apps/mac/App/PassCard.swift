import SwiftUI
import TalloSweepKit

extension SweepStatus {
  /// Too early in the pass for a time left worth showing: the runner's rates rest on a minute of a few boards (a
  /// lane that finished one Workday board in its first minute would claim 30 hours).
  var isEstimating: Bool { elapsedSec < 10 * 60 }
}

/// This pass while one runs (a slim progress bar, value pills, failures and the row budget); between passes, the
/// next pass as one compact row.
struct PassCard: View {
  let model: SweepModel

  var body: some View {
    if model.isAlive, let status = model.status {
      running(status)
    } else if !needsFix, let freshness = model.freshness {
      between(freshness)
    }
  }

  /// A failed start or a setup problem: the problem banner already says what to do, so no pass preview.
  private var needsFix: Bool {
    if case .failed = model.phase { return true }
    return model.setupFailure != nil
  }

  // MARK: Running

  private func running(_ status: SweepStatus) -> some View {
    let held = model.heldReason != nil
    let bad = status.boardsFailed + status.boardsStuck
    let cost = status.cost
    let fraction = cost.budgetFraction
    return VStack(alignment: .leading, spacing: 8) {
      CapsuleProgress(value: status.overallProgress, tint: held ? .gray : .green, height: 6)
      HStack(spacing: 6) {
        ValuePill(text: "\(status.boardsDone.formatted()) / \(status.boardsDue.formatted())")
        if !held {
          ValuePill(text: timeLeft(status), symbol: "clock")
            .help(timeLeftHelp(status))
        }
        if bad > 0 {
          ValuePill(
            text: "\(bad)", symbol: "exclamationmark.triangle.fill", tint: .secondary,
            fill: Color.secondary.opacity(0.14), horizontalPadding: 5
          )
          .help(problemDetail(failed: status.boardsFailed, stuck: status.boardsStuck))
          .accessibilityLabel(bad == 1 ? "1 failed or stuck" : "\(bad) failed or stuck")
          .accessibilityValue(problemDetail(failed: status.boardsFailed, stuck: status.boardsStuck))
        }
        Spacer(minLength: 0)
      }
      if fraction > 0.5 {
        budgetGauge(cost, fraction: fraction)
      }
    }
    .padding(12)
    .panel(padding: 0)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("This pass")
    .accessibilityValue(accessibilityValue(status, held: held))
  }

  private func timeLeft(_ status: SweepStatus) -> String {
    if status.isEstimating { return "measuring" }
    switch status.passEta {
    case .done: return "done"
    case .unknown: return "unknown"
    case .about(let minutes): return "~\(Format.eta(minutes: minutes))"
    case .atLeast(let minutes): return "≥ \(Format.eta(minutes: minutes))"
    }
  }

  private func timeLeftHelp(_ status: SweepStatus) -> String {
    let elapsed = Format.duration(Double(status.elapsedSec))
    if status.isEstimating {
      return "Measuring the pace before estimating the time left. \(elapsed) in."
    }
    switch status.passEta {
    case .done: return "Finishing the last boards. \(elapsed) in."
    case .unknown: return "Time left not known yet. \(elapsed) in."
    case .about(let minutes): return "About \(Format.eta(minutes: minutes)) left. \(elapsed) in."
    case .atLeast(let minutes): return "At least \(Format.eta(minutes: minutes)) left. \(elapsed) in."
    }
  }

  private func budgetGauge(_ cost: SweepStatus.Cost, fraction: Double) -> some View {
    HStack(spacing: 6) {
      Image(systemName: "gauge.with.dots.needle.50percent")
        .font(.caption2.weight(.semibold))
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(fraction > 0.8 ? .orange : .secondary)
      CapsuleProgress(value: fraction, tint: fraction > 0.8 ? .orange : .accentColor, height: 4)
        .frame(maxWidth: .infinity)
      Text("\(Int((fraction * 100).rounded()))%")
        .font(.caption2.weight(.medium))
        .monospacedDigit()
        .foregroundStyle(fraction > 0.8 ? .orange : .secondary)
    }
    .help(
      "Rows written: \(Format.count(cost.rowsWritten)) of \(Format.count(cost.budget)). The most database rows one pass may write. At the budget every lane holds; raise it in Settings."
    )
  }

  private func accessibilityValue(_ status: SweepStatus, held: Bool) -> String {
    var parts = ["\(status.boardsDone) of \(status.boardsDue) boards done."]
    if held {
      parts.append(model.heldReason?.explanation ?? "The pass is held.")
    } else {
      parts.append(timeLeftHelp(status))
    }
    if status.boardsFailed > 0 || status.boardsStuck > 0 {
      parts.append(problemDetail(failed: status.boardsFailed, stuck: status.boardsStuck))
    }
    if status.cost.budget > 0 {
      parts.append(
        "\(Format.count(status.cost.rowsWritten)) of \(Format.count(status.cost.budget)) rows written, \(Int((status.cost.budgetFraction * 100).rounded())) percent of the row budget."
      )
    }
    return parts.joined(separator: " ")
  }

  private func problemDetail(failed: Int, stuck: Int) -> String {
    let parts = [
      failed > 0 ? "\(failed) failed" : nil,
      stuck > 0 ? "\(stuck) stuck" : nil,
    ].compactMap { $0 }
    return parts.joined(separator: ", ") + ". Each is retried after a back-off: 1, 3, 6 hours, then daily."
  }

  // MARK: Between passes

  private func between(_ freshness: Freshness) -> some View {
    let estimate = NextPassEstimate(boards: plannedBoards ?? freshness.dueNow, last: model.lastPass)
    let label = betweenLabel
    let boardText = estimate.boards == 0 ? "No boards due" : "~\(Format.count(estimate.boards)) boards"
    let durationText = estimate.duration.map { "~\(Format.shortAge($0))" }
    let help = betweenHelp(estimate: estimate)
    return HStack(spacing: 6) {
      Image(systemName: "clock")
        .font(.callout.weight(.semibold))
        .symbolRenderingMode(.hierarchical)
        .foregroundStyle(.secondary)
        .accessibilityHidden(true)
      Text(label)
        .font(.callout.weight(.semibold))
        .lineLimit(1)
      Spacer(minLength: 4)
      ValuePill(text: boardText)
      if let durationText {
        ValuePill(text: durationText)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .panel(padding: 0)
    .help(help)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Next pass")
    .accessibilityValue(help)
  }

  /// Boards the planned pass would take, from the plan; nil without one.
  private var plannedBoards: Int? {
    switch model.waitReason {
    case .batch(let boards), .waited(let boards): boards
    case .nothingDue: 0
    case .cooldown, nil: model.plan?.dueNow(lanes: model.batching.lanes)
    }
  }

  /// The pass preview's leading label; the time itself stays in the hero.
  private var betweenLabel: String {
    switch model.phase {
    case .waiting, .starting: return "Next pass"
    case .held(.user): return "On Resume"
    case .held: return "When clear"
    case .failed: return "After a fix"
    case .idle, .finished, .stopped: return "On Start"
    case .running, .draining, .unresponsive: return "Next pass"
    }
  }

  private func betweenHelp(estimate: NextPassEstimate) -> String {
    var parts: [String] = []
    switch model.phase {
    case .waiting(let date): parts.append(HeroCopy.waiting(until: date, model: model, now: model.minute))
    case .starting: parts.append("Launching the runner.")
    case .held(.user): parts.append("Paused until you press Resume.")
    case .held(let reason): parts.append(reason.explanation)
    case .failed: parts.append("Next pass starts after a fix and Start.")
    case .idle: parts.append("Keep refreshing is off; passes run when you press Start.")
    case .finished: parts.append("The last pass finished. Keep refreshing is off; press Start to run another pass.")
    case .stopped: parts.append("The last pass was stopped. Press Start to run another pass.")
    case .unresponsive: parts.append("It has not reported for over a minute.")
    case .running, .draining: parts.append(HeroCopy.sentence(model.phase, model: model, now: model.minute))
    }
    if estimate.boards > 0 {
      parts.append(estimate.duration.map { "About \(Format.count(estimate.boards)) boards, taking about \(Format.shortAge($0))." }
        ?? "About \(Format.count(estimate.boards)) boards; time not known yet.")
    } else {
      parts.append("No boards are due yet.")
    }
    if let last = model.lastPass {
      parts.append(
        "Last pass: \(last.done) boards in \(Format.age(last.duration)), ended \(Format.age(model.minute.timeIntervalSince(last.endedAt))) ago."
      )
    }
    return parts.joined(separator: " ")
  }
}
