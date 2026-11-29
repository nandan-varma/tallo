import SwiftUI
import TalloSweepKit

@main
struct TalloSweepApp: App {
  @State private var model: SweepModel

  init() {
    let model = SweepModel(paths: Self.paths())
    _model = State(initialValue: model)
    // The tests run inside this app. It must not start real passes while they do.
    if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil { model.begin() }
  }

  /// `--sweep-dir <folder>` points the app at another set of sweep files (for trying it without a real sweep).
  private static func paths() -> SweepPaths {
    let arguments = CommandLine.arguments
    if let flag = arguments.firstIndex(of: "--sweep-dir"), arguments.indices.contains(flag + 1) {
      return SweepPaths(directory: URL(fileURLWithPath: arguments[flag + 1], isDirectory: true))
    }
    return .standard
  }

  var body: some Scene {
    MenuBarExtra {
      PopoverView(model: model)
    } label: {
      MenuBarLabel(model: model)
    }
    .menuBarExtraStyle(.window)

    // The same view in an ordinary window, for keeping it on screen. Not opened at launch.
    Window("Tallo Sweep", id: DashboardWindow.id) {
      PopoverView(model: model, inWindow: true)
    }
    .windowResizability(.contentSize)
    .defaultLaunchBehavior(.suppressed)

    Window("Boards", id: BoardsWindow.id) {
      BoardsView(model: model)
    }
    .defaultSize(width: 760, height: 600)
    .defaultLaunchBehavior(.suppressed)

    Settings {
      SettingsView(model: model)
    }
  }
}

enum DashboardWindow {
  static let id = "dashboard"
}

enum BoardsWindow {
  static let id = "boards"
}
