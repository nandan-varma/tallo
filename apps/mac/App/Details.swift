import SwiftUI
import TalloSweepKit

/// What needs you, in plain words, each with the button that fixes it: a setup problem, a crash, a silent sweep or a
/// spent budget. A board that failed for good is not here: that is normal for a sweep this size, and it shows on its
/// lane.
struct ProblemList: View {
  let model: SweepModel
  let openSettings: () -> Void

  var body: some View {
    let items = problems
    if !items.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(items) { item in
          VStack(alignment: .leading, spacing: 6) {
            Label(item.title, systemImage: "exclamationmark.triangle.fill")
              .font(.callout.weight(.medium))
              .foregroundStyle(.orange)
              .fixedSize(horizontal: false, vertical: true)
            if let detail = item.detail {
              Text(detail).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                .lineLimit(5)
                .fixedSize(horizontal: false, vertical: true)
            }
            if !item.actions.isEmpty {
              HStack(spacing: 8) {
                ForEach(item.actions) { action in
                  Button(action.title, action: action.run)
                    .buttonStyle(.glass)
                    .controlSize(.small)
                }
              }
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(12)
          .glassEffect(.regular.tint(.orange.opacity(0.12)), in: .rect(cornerRadius: 14))
          .accessibilityElement(children: .contain)
        }
      }
    }
  }

  private struct Action: Identifiable {
    var title: String
    var run: () -> Void
    var id: String { title }
  }

  private struct Item: Identifiable {
    var title: String
    var detail: String?
    var actions: [Action] = []
    var id: String { title }
  }

  private var problems: [Item] {
    var items: [Item] = []
    let showLog = Action(title: "Show Log") { model.openLogs() }
    if let failure = model.setupFailure {
      for (index, problem) in failure.problems.enumerated() {
        var actions: [Action] = []
        switch problem {
        case .repoMissing, .runnerMissing:
          if let suggested = model.suggestedRepo {
            actions.append(Action(title: "Use \(suggested)") { model.useRepo(suggested) })
          }
        case .nodeMissing, .credentialsMissing:
          break
        }
        actions.append(Action(title: "Open Settings", run: openSettings))
        // One retry for the lot: every problem is checked again.
        if index == 0 { actions.append(Action(title: "Try Again") { model.start() }) }
        items.append(Item(title: problem.message, detail: problem.fix, actions: actions))
      }
    } else if case .failed(let message) = model.phase {
      items.append(
        Item(
          title: message, detail: model.crashDetail.isEmpty ? nil : model.crashDetail,
          actions: [Action(title: "Try Again") { model.start() }, showLog]))
    }
    if let error = model.writeError {
      items.append(Item(title: "A setting was not saved", detail: error, actions: [showLog]))
    }
    if let error = model.lookError, model.setupFailure == nil {
      items.append(
        Item(
          title: "Could not check which boards are due",
          detail: "No pass starts by itself until this works. \(error)",
          actions: [showLog, Action(title: "Open Settings", run: openSettings)]))
    }
    if case .unresponsive = model.health {
      items.append(
        Item(
          title: "The sweep stopped reporting", detail: "It is running but its status is over a minute old.",
          actions: [showLog, Action(title: "Stop It") { model.stop() }]))
    }
    if model.pause.reasons.contains(.budget) {
      items.append(
        Item(
          title: "The pass is at its row budget", detail: PauseReason.budget.explanation,
          actions: [Action(title: "Raise Budget…", run: openSettings)]))
    }
    return Array(items.prefix(4))
  }
}

/// The sweep's own words about what it just decided.
struct EventList: View {
  let events: [SweepEvent]
  @State private var isExpanded = false

  var body: some View {
    if !events.isEmpty {
      DisclosureGroup(isExpanded: $isExpanded) {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(events.suffix(10).reversed()) { event in
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              Text(event.date, format: .dateTime.hour().minute())
                .font(.caption2).foregroundStyle(.tertiary).monospacedDigit()
                .frame(width: 38, alignment: .leading)
              Text(event.message)
                .font(.caption)
                .foregroundStyle(event.level == .warn ? .orange : .secondary)
                .lineLimit(2)
                .textSelection(.enabled)
            }
          }
        }
        .padding(.top, 6)
      } label: {
        Text("Recent activity").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
      }
    }
  }
}
