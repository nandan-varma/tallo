import AppKit
import SwiftUI

/// The window that opens from the menu bar: the hero (freshness ring, state and controls), problems, the pass and the
/// lanes. Lane details and the activity log open as pages inside it, with a back chevron.
struct PopoverView: View {
  let model: SweepModel
  /// True when shown in its own window rather than the menu bar window.
  var inWindow = false
  @Environment(\.openSettings) private var openSettings
  @Environment(\.openWindow) private var openWindow
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var page: Page
  @State private var contentHeight: CGFloat = 420
  @State private var onScreen = false

  enum Page: Hashable {
    case home
    case lane(String)
    case activity
  }

  init(model: SweepModel, inWindow: Bool = false, initialPage: Page = .home) {
    self.model = model
    self.inWindow = inWindow
    _page = State(initialValue: initialPage)
  }

  var body: some View {
    VStack(spacing: 0) {
      // The window fits its content up to a limit, then scrolls.
      if contentHeight > Self.maxContentHeight {
        ScrollView {
          pageBody
        }
        .scrollIndicators(.automatic)
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: Self.maxContentHeight)
      } else {
        pageBody
      }
      Divider()
      footer
    }
    .frame(width: 340)
    .environment(\.popoverOnScreen, onScreen)
    .background {
      // Refresh Now (⌘R) works from every page, with the same availability as the hero's Refresh button.
      Button("Refresh Now") { model.start() }
        .buttonStyle(.plain)
        .keyboardShortcut("r")
        .disabled(!model.canRefreshNow)
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
    }
    // Reads quickly only while this is on screen; the app idles otherwise. Closing returns to the main page.
    .onScreenChange { visible in
      onScreen = visible
      if visible {
        model.viewerAppeared()
      } else {
        model.viewerDisappeared()
        page = .home
      }
    }
  }

  private var pageBody: some View {
    pageContent
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(16)
      .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
  }

  private static let maxContentHeight: CGFloat = 600

  @ViewBuilder private var pageContent: some View {
    Group {
      switch page {
      case .home:
        HomePage(model: model, openSettings: showSettings, openLane: { go(.lane($0)) })
      case .lane(let name):
        LanePage(model: model, name: name, back: { go(.home) })
      case .activity:
        ActivityPage(events: model.events, lanes: knownLanes, back: { go(.home) })
      }
    }
    .id(page)
    .transition(.opacity.combined(with: .scale(scale: 0.985, anchor: .top)))
  }

  private var knownLanes: Set<String> {
    var names = Set(model.status?.lanes.map(\.name) ?? [])
    if let lanes = model.freshness?.lanes { names.formUnion(lanes.keys) }
    names.formUnion(model.laneControls.keys)
    return names
  }

  private func go(_ target: Page) {
    guard target != page else { return }
    withAnimation(reduceMotion ? nil : .smooth(duration: 0.22)) { page = target }
  }

  private func showSettings() {
    NSApp.activate()
    openSettings()
  }

  private var footer: some View {
    HStack(spacing: 4) {
      Button {
        NSApp.activate()
        openWindow(id: BoardsWindow.id)
      } label: {
        Label("Boards", systemImage: "tablecells")
          .frame(width: 28, height: 28)
          .contentShape(.rect)
      }
      .keyboardShortcut("b")
      .help("Every board with its age: pin, skip or collect one now (⌘B)")
      .accessibilityLabel("Boards")
      .accessibilityHint("Opens the Boards window")

      Button {
        go(page == .activity ? .home : .activity)
      } label: {
        Label("Activity", systemImage: "clock.arrow.circlepath")
          .frame(width: 28, height: 28)
          .contentShape(.rect)
      }
      .help("Recent sweep activity")
      .accessibilityLabel("Activity")
      .accessibilityValue(page == .activity ? "Showing" : "")
      .foregroundStyle(page == .activity ? .primary : .secondary)

      Button(action: showSettings) {
        Label("Settings", systemImage: "gearshape")
          .frame(width: 28, height: 28)
          .contentShape(.rect)
      }
      .keyboardShortcut(",")
      .help("Schedule, pausing rules, runner and notifications (⌘,)")
      .accessibilityLabel("Settings")

      Spacer(minLength: 0)

      Menu {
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
      } label: {
        Image(systemName: "ellipsis.circle")
          .frame(width: 28, height: 28)
          .contentShape(.rect)
      }
      .menuStyle(.button)
      .buttonStyle(.plain)
      .menuIndicator(.hidden)
      .fixedSize()
      .help("More actions: Refresh Now, Stop This Pass, Open in Window, Show Sweep Files")
      .accessibilityLabel("More actions")

      Button {
        QuitFlow.run(model: model)
      } label: {
        Label("Quit", systemImage: "power")
          .frame(width: 28, height: 28)
          .contentShape(.rect)
      }
      .keyboardShortcut("q")
      .help("Quit Tallo Sweep (⌘Q)")
      .accessibilityLabel("Quit")
    }
    .labelStyle(.iconOnly)
    .buttonStyle(.plain)
    .foregroundStyle(.secondary)
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
  }
}

/// A lane detail page that returns to the main page once loaded data shows the lane no longer exists.
private struct LanePage: View {
  let model: SweepModel
  let name: String
  let back: () -> Void

  private var missing: Bool {
    guard model.status != nil || model.freshness != nil else { return false }
    var names = Set(model.status?.lanes.map(\.name) ?? [])
    if let lanes = model.freshness?.lanes { names.formUnion(lanes.keys) }
    return !names.contains(name)
  }

  var body: some View {
    LaneDetailPage(model: model, name: name, back: back)
      .onChange(of: missing, initial: true) { _, isMissing in
        if isMissing { back() }
      }
  }
}

/// The main page: hero, problems, this pass and the lane list. Each section observes only what it reads.
private struct HomePage: View {
  let model: SweepModel
  let openSettings: () -> Void
  let openLane: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HeroView(model: model)
      ProblemList(model: model, openSettings: openSettings)
      PassCard(model: model)
      LaneList(model: model, openLane: openLane)
    }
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
