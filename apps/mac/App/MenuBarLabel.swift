import AppKit
import SwiftUI

/// What sits in the menu bar: a symbol for the state and how long ago the whole catalogue was last completed.
struct MenuBarLabel: View {
  let model: SweepModel
  @Environment(\.openWindow) private var openWindow

  var body: some View {
    // No TimelineView here: inside a MenuBarExtra label, `.periodic(from: .now, ...)` builds a new schedule on every
    // render, and each render invalidates the label again, an endless update loop on the main thread at launch.
    // The model's minute clock moves the age instead.
    let phase = model.phase
    let now = model.minute
    let age = model.freshness?.oldestAge(now: now)
    let overdue = model.freshness?.isOverdue(now: now) ?? false
    HStack(spacing: 4) {
      Image(systemName: overdue && phase.isHealthy ? "exclamationmark.triangle.fill" : phase.symbol)
        .symbolRenderingMode(.hierarchical)
      if let age, model.settings.menuBar == .symbolAndAge { Text(Format.shortAge(age)).monospacedDigit() }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Tallo Sweep")
    .accessibilityValue(
      age.map { "\(phase.title). Whole catalogue last completed \(Format.age($0)) ago." } ?? phase.title)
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
