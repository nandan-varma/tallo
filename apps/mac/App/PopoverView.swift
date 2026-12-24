import AppKit
import SwiftUI

/// The window that opens from the menu bar: what the sweep is doing, how fresh the catalogue is, the one or two
/// things to do about it, and the details below.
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
        VStack(alignment: .leading, spacing: 14) {
          StatusHeader(model: model)
          ProblemList(model: model, openSettings: showSettings)
          CatalogueCard(model: model)
          ControlBar(model: model)
          PassCard(model: model)
          LaneList(model: model)
          EventList(events: model.events)
        }
        .padding(16)
        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
      }
      .scrollIndicators(.automatic)
      .scrollBounceBehavior(.basedOnSize)
      // The window fits its content up to a limit, then scrolls.
      .frame(height: min(contentHeight, Self.maxContentHeight))
      Divider()
      footer
    }
    .frame(width: 360)
    // Reads quickly only while this is on screen; the app idles otherwise.
    .onScreenChange { visible in visible ? model.viewerAppeared() : model.viewerDisappeared() }
  }

  private static let maxContentHeight: CGFloat = 600

  private func showSettings() {
    NSApp.activate()
    openSettings()
  }

  private var footer: some View {
    HStack(spacing: 14) {
      Button {
        NSApp.activate()
        openWindow(id: BoardsWindow.id)
      } label: {
        Label("Boards", systemImage: "list.bullet.rectangle")
      }
      .keyboardShortcut("b")
      .help("Every board with its age: pin, skip or collect one now (⌘B)")
      Button(action: showSettings) {
        Label("Settings", systemImage: "gearshape")
      }
      .keyboardShortcut(",")
      .help("Schedule, pausing rules, runner and notifications (⌘,)")
      Spacer()
      Menu("More actions", systemImage: "ellipsis.circle") {
        Button("Refresh Now", systemImage: "arrow.clockwise") { model.start() }
          .disabled(model.isActive || model.pause.reasons.contains(.user))
        Button("Stop This Pass", systemImage: "stop") { model.stop() }
          .disabled(!model.isActive)
        Divider()
        if !inWindow {
          Button("Open in Window", systemImage: "macwindow") {
            NSApp.activate()
            openWindow(id: DashboardWindow.id)
          }
        }
        Button("Show Sweep Files", systemImage: "folder") { model.openLogs() }
      }
      .labelStyle(.iconOnly)
      .menuIndicator(.hidden)
      .fixedSize()
      .help("More actions")
      Button("Quit", systemImage: "power") { QuitFlow.run(model: model) }
        .labelStyle(.iconOnly)
        .keyboardShortcut("q")
        .help("Quit Tallo Sweep (⌘Q)")
    }
    .labelStyle(.titleAndIcon)
    .buttonStyle(.borderless)
    .menuStyle(.borderlessButton)
    .padding(.horizontal, 12)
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
    alert.messageText = "A pass is still running"
    alert.informativeText =
      "Leave it running in the background, or stop it first. Either way the next pass picks up the boards it did not reach."
    alert.addButton(withTitle: "Quit and Keep Running")
    alert.addButton(withTitle: "Stop Pass and Quit")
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
