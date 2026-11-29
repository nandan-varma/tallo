import AppKit
import SwiftUI
import TalloSweepKit

/// The window that opens from the menu bar.
struct PopoverView: View {
  @Bindable var model: SweepModel
  /// True when shown in its own window rather than the menu bar window.
  var inWindow = false
  @Environment(\.openSettings) private var openSettings
  @Environment(\.openWindow) private var openWindow
  @State private var contentHeight: CGFloat = 420

  var body: some View {
    VStack(spacing: 0) {
      ScrollView {
        VStack(spacing: 16) {
          CatalogueCard(model: model)
          ControlBar(model: model)
          keepRefreshing
          ProblemList(model: model)
          PassCard(model: model)
          LaneList(model: model)
          EventList(events: model.events)
        }
        .padding(16)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
      }
      .scrollIndicators(.never)
      .scrollBounceBehavior(.basedOnSize)
      // The window fits its content up to a limit, then scrolls.
      .frame(height: min(contentHeight, Self.maxContentHeight))
      Divider().opacity(0.5)
      footer
    }
    .frame(width: 400)
  }

  private static let maxContentHeight: CGFloat = 620

  private var keepRefreshing: some View {
    Toggle(isOn: $model.settings.keepRefreshing) {
      VStack(alignment: .leading, spacing: 1) {
        Text("Keep refreshing")
        Text("Starts the next pass \(model.settings.cooldownMinutes) min after one ends.")
          .font(.caption).foregroundStyle(.secondary)
      }
    }
    .toggleStyle(.switch)
    .padding(.horizontal, 4)
  }

  private var footer: some View {
    HStack(spacing: 10) {
      Button("Boards") {
        NSApp.activate()
        openWindow(id: BoardsWindow.id)
      }
      .help("Choose which boards run, and collect one now")
      Button("Settings") {
        NSApp.activate()
        openSettings()
      }
      Button("Log") { model.openLogs() }
        .help("Open the log folder")
      Spacer()
      if !inWindow {
        Button {
          NSApp.activate()
          openWindow(id: DashboardWindow.id)
        } label: {
          Image(systemName: "macwindow")
        }
        .help("Open in a window")
        .accessibilityLabel("Open in a window")
      }
      Button {
        QuitFlow.run(model: model)
      } label: {
        Image(systemName: "power")
      }
      .help("Quit Tallo Sweep")
      .accessibilityLabel("Quit")
    }
    .buttonStyle(.borderless)
    .controlSize(.regular)
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
  }
}

/// Quit, asking what to do with a sweep that is still going.
@MainActor
enum QuitFlow {
  static func run(model: SweepModel) {
    guard model.isActive else {
      NSApp.terminate(nil)
      return
    }
    let alert = NSAlert()
    alert.messageText = "A sweep is still running"
    alert.informativeText = "You can leave it running in the background, or stop it first. It resumes where it left off either way."
    alert.addButton(withTitle: "Quit and Keep Running")
    alert.addButton(withTitle: "Stop Sweep and Quit")
    alert.addButton(withTitle: "Cancel")
    NSApp.activate()
    switch alert.runModal() {
    case .alertFirstButtonReturn:
      NSApp.terminate(nil)
    case .alertSecondButtonReturn:
      model.stop()
      NSApp.terminate(nil)
    default:
      break
    }
  }
}
