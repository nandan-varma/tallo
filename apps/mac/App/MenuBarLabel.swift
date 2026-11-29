import AppKit
import SwiftUI
import TalloSweepKit

/// What sits in the menu bar: a symbol for the state and how long ago the whole catalogue was last completed.
struct MenuBarLabel: View {
  let model: SweepModel
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    TimelineView(.periodic(from: .now, by: 60)) { context in
      let phase = model.phase
      let age = model.freshness?.oldestAge(now: context.date)
      let overdue = model.freshness?.isOverdue(now: context.date) ?? false
      HStack(spacing: 4) {
        Image(systemName: overdue && phase.isHealthy ? "exclamationmark.triangle.fill" : phase.symbol)
          .symbolRenderingMode(.hierarchical)
        if let age { Text(Format.shortAge(age)).monospacedDigit() }
      }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("Tallo Sweep")
      .accessibilityValue(
        age.map { "\(phase.title). Whole catalogue last completed \(Format.age($0)) ago." } ?? phase.title)
    }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
      model.end()
    }
    .task {
      if CommandLine.arguments.contains("--show-dashboard") {
        NSApp.activate()
        openWindow(id: DashboardWindow.id)
      }
    }
  }
}

extension SweepModel.Phase {
  /// Refreshing or waiting: states where an old catalogue is the thing to flag.
  var isHealthy: Bool {
    switch self {
    case .running, .waiting, .starting: true
    default: false
    }
  }
}
