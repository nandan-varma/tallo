import AppKit
import SwiftUI
import TalloSweepKit

/// What sits in the menu bar: a symbol for the state and the share of boards updated in the last 24 hours.
struct MenuBarLabel: View {
  let model: SweepModel
  @Environment(\.openWindow) private var openWindow

  /// The menu bar's figure, shared with the Settings preview: `92%`, or nil before the first numbers.
  static func figure(_ freshness: Freshness?) -> String? {
    freshness?.buckets.todayFraction.map(Format.percent)
  }

  var body: some View {
    // No TimelineView here: inside a MenuBarExtra label, `.periodic(from: .now, ...)` builds a new schedule on every
    // render, and each render invalidates the label again, an endless update loop on the main thread at launch.
    // The model's minute clock moves the overdue check instead.
    let phase = model.phase
    let overdue = model.freshness?.isOverdue(now: model.minute) ?? false
    let figure = Self.figure(model.freshness)
    HStack(spacing: 4) {
      Image(systemName: overdue && phase.isHealthy ? "exclamationmark.triangle.fill" : phase.symbol)
        .symbolRenderingMode(.hierarchical)
      if let figure, model.settings.menuBar == .symbolAndAge { Text(figure).monospacedDigit() }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Tallo Sweep")
    .accessibilityValue(figure.map { "\(phase.title). \($0) of boards updated in the last 24 hours." } ?? phase.title)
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
