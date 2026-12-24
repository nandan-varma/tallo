import SwiftUI
import TalloSweepKit

/// What needs you, at most one compact orange glass banner for the first problem, with its primary fix and the rest
/// behind the menu or the `+N` chip. A board that failed for good is not here: that is normal for a sweep this size,
/// and it shows on its lane.
struct ProblemList: View {
  let model: SweepModel
  let openSettings: () -> Void
  @State private var expanded = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let items = problems()
    if !items.isEmpty {
      let shown = expanded ? items : Array(items.prefix(1))
      GlassGroup(spacing: 8) {
        VStack(spacing: 8) {
          ForEach(Array(shown.enumerated()), id: \.element.id) { index, item in
            ProblemBanner(
              item: item,
              moreCount: index == 0 && items.count > 1 ? items.count - 1 : nil,
              allExpanded: expanded
            ) {
              withAnimation(reduceMotion ? nil : .smooth(duration: 0.22)) { expanded.toggle() }
            }
          }
        }
      }
    }
  }

  fileprivate struct Action: Identifiable {
    var title: String
    var run: () -> Void
    var id: String { title }
  }

  fileprivate struct Item: Identifiable {
    var id: String
    var title: String
    var detail: String?
    var primary: Action?
    var secondary: [Action] = []
  }

  private func problems() -> [Item] {
    var items: [Item] = []
    let showLog = Action(title: "Show Log") { model.openLogs() }
    if let failure = model.setupFailure {
      for (index, problem) in failure.problems.enumerated() {
        let retry = index == 0 ? Action(title: "Try Again") { model.start() } : nil
        let settings = Action(title: "Open Settings", run: openSettings)
        var primary: Action
        var secondary: [Action] = []
        switch problem {
        case .repoMissing, .runnerMissing:
          if let suggested = model.suggestedRepo {
            primary = Action(title: "Use \(suggested)") { model.useRepo(suggested) }
            secondary = [settings, retry].compactMap { $0 }
          } else {
            primary = settings
            secondary = [retry].compactMap { $0 }
          }
        case .nodeMissing, .credentialsMissing:
          primary = settings
          secondary = [retry].compactMap { $0 }
        }
        items.append(
          Item(
            id: "setup-\(index)-\(problem.id)", title: problem.shortTitle,
            detail: "\(problem.message) \(problem.fix)", primary: primary, secondary: secondary))
      }
    } else if case .failed(let message) = model.phase {
      let detail = [message, model.crashDetail.isEmpty ? nil : model.crashDetail].compactMap { $0 }.joined(separator: "\n")
      items.append(
        Item(
          id: "failed-\(message)", title: shortFailureTitle(message), detail: detail,
          primary: Action(title: "Try Again") { model.start() }, secondary: [showLog]))
    }
    if let error = model.writeError {
      items.append(
        Item(
          id: "write", title: "A setting was not saved", detail: error,
          primary: Action(title: "Show Log") { showLog.run() }))
    }
    if !model.readErrors.isEmpty {
      items.append(
        Item(
          id: "read", title: "Couldn't read the sweep's files", detail: model.readErrors.joined(separator: "\n"),
          primary: Action(title: "Show Log") { showLog.run() }))
    }
    if let error = model.lookError, model.setupFailure == nil {
      items.append(
        Item(
          id: "look", title: "Couldn't check due boards",
          detail: "No pass starts by itself until this works. \(error)",
          primary: Action(title: "Open Settings", run: openSettings), secondary: [showLog]))
    }
    if case .unresponsive = model.health {
      items.append(
        Item(
          id: "unresponsive", title: "Sweep stopped reporting",
          detail: "It is running but its status is over a minute old.",
          primary: Action(title: "Stop It") { model.stop() }, secondary: [showLog]))
    }
    if model.pause.reasons.contains(.budget) {
      items.append(
        Item(
          id: "budget", title: "Row budget reached", detail: PauseReason.budget.explanation,
          primary: Action(title: "Raise Budget…", run: openSettings)))
    }
    return Array(items.prefix(4))
  }

  private func shortFailureTitle(_ message: String) -> String {
    if message == SweepModel.noLanesOn { return "All lanes are off" }
    if message.hasPrefix("Stopped with code") { return message.hasSuffix(".") ? String(message.dropLast()) : message }
    return "Couldn't start"
  }
}

private extension SetupProblem {
  var shortTitle: String {
    switch self {
    case .repoMissing: "Folder not found"
    case .runnerMissing: "Runner missing"
    case .nodeMissing: "Node not found"
    case .credentialsMissing: "Credentials missing"
    }
  }
}

private struct ProblemBanner: View {
  let item: ProblemList.Item
  let moreCount: Int?
  let allExpanded: Bool
  let toggleAll: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.callout.weight(.semibold))
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(.orange)
          .accessibilityHidden(true)
        Text(item.title)
          .font(.callout.weight(.semibold))
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
          .help(item.detail ?? item.title)
          .accessibilityLabel(item.title)
          .accessibilityValue(item.detail ?? "")
        Spacer(minLength: 4)
        if let primary = item.primary {
          Button(primary.title, action: primary.run)
            .popoverGlassButton(circle: false)
            .controlSize(.small)
            .help(primary.title)
            .accessibilityHint(primary.title)
        }
        if !item.secondary.isEmpty {
          Menu {
            ForEach(item.secondary) { action in
              Button(action.title, action: action.run)
            }
          } label: {
            Image(systemName: "ellipsis").font(.caption.weight(.semibold)).frame(width: 20, height: 20)
          }
          .menuStyle(.button)
          .buttonStyle(.plain)
          .menuIndicator(.hidden)
          .fixedSize()
          .help("More actions")
          .accessibilityLabel("More actions")
        }
      }
      if let moreCount {
        Button(action: toggleAll) {
          if allExpanded {
            Image(systemName: "chevron.up")
              .font(.caption2.weight(.bold))
              .frame(height: 18)
              .padding(.horizontal, 7)
          } else {
            Text("+\(moreCount)")
              .font(.caption.weight(.semibold))
              .monospacedDigit()
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
          }
        }
        .buttonStyle(.plain)
        .foregroundStyle(.orange)
        .background(.orange.opacity(0.14), in: .capsule)
        .help(allExpanded ? "Show fewer problems" : "Show all problems")
        .accessibilityLabel(allExpanded ? "Show fewer problems" : "Show \(moreCount) more problems")
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .popoverGlass(tint: Color.orange.opacity(0.12), interactive: false, in: .rect(cornerRadius: 16))
    .accessibilityElement(children: .contain)
  }
}

/// The sweep's own words about what it just decided, on the Activity page.
struct EventList: View {
  let events: [SweepEvent]
  let lanes: Set<String>

  var body: some View {
    let shown = Array(events.reversed())
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(shown.enumerated()), id: \.element.id) { index, event in
        if index > 0 { Divider().opacity(0.5) }
        EventRow(event: event, lanes: lanes)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 4)
    .panel(padding: 0)
  }
}

private struct EventRow: View {
  let event: SweepEvent
  let lanes: Set<String>

  private var splitMessage: (tag: String?, body: String) {
    guard let range = event.message.range(of: ": ") else { return (nil, event.message) }
    let prefix = String(event.message[..<range.lowerBound])
    guard !prefix.isEmpty, !prefix.contains(" "), lanes.contains(prefix) else { return (nil, event.message) }
    return (prefix, String(event.message[range.upperBound...]))
  }

  var body: some View {
    let parts = splitMessage
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Text(event.date, format: .dateTime.hour().minute())
        .font(.caption.monospacedDigit())
        .foregroundStyle(.tertiary)
        .lineLimit(1)
        .frame(width: 58, alignment: .leading)
      HStack(alignment: .firstTextBaseline, spacing: 6) {
        if let tag = parts.tag {
          Text(tag)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(event.level == .warn ? .orange : .secondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(
              event.level == .warn ? Color.orange.opacity(0.14) : Color.secondary.opacity(0.12),
              in: .rect(cornerRadius: 5))
            .fixedSize()
        }
        Text(parts.body)
          .font(.callout)
          .foregroundStyle(event.level == .warn ? .orange : .primary)
          .fixedSize(horizontal: false, vertical: true)
          .textSelection(.enabled)
      }
    }
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      (event.level == .warn ? "Warning, " : "")
        + "\(event.date.formatted(date: .omitted, time: .shortened)). "
        + (parts.tag.map { "\($0): \(parts.body)" } ?? parts.body))
    .help(event.date.formatted(date: .abbreviated, time: .shortened))
  }
}

/// The activity log, off the main page and reached from the footer.
struct ActivityPage: View {
  let events: [SweepEvent]
  let lanes: Set<String>
  let back: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      SubpageHeader(title: "Activity", back: back) {
        if !events.isEmpty {
          Text("\(events.count)").font(.caption).foregroundStyle(.tertiary).monospacedDigit()
        }
      }
      if events.isEmpty {
        Text("No activity yet").font(.callout).foregroundStyle(.secondary).padding(.vertical, 24)
      } else {
        EventList(events: events, lanes: lanes)
      }
    }
  }
}
