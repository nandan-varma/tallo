import SwiftUI
import TalloSweepKit

/// Pause and Resume, large; Refresh now beside it when nothing is running.
struct ControlBar: View {
  let model: SweepModel

  private var userPaused: Bool { model.pause.reasons.contains(.user) }

  var body: some View {
    GlassEffectContainer(spacing: 10) {
      HStack(spacing: 10) {
        primary
        if !model.isActive, !userPaused, model.settings.keepRefreshing {
          Button {
            model.start()
          } label: {
            Label("Refresh now", systemImage: "arrow.clockwise")
          }
          .buttonStyle(.glass)
          .help("Start the next pass now instead of waiting.")
        }
      }
      .controlSize(.large)
    }
  }

  @ViewBuilder private var primary: some View {
    if userPaused {
      Button {
        model.resumeByUser()
      } label: {
        Label("Resume", systemImage: "play.fill").frame(maxWidth: .infinity)
      }
      .buttonStyle(.glassProminent)
      .keyboardShortcut(.defaultAction)
      .help("Start refreshing again.")
    } else if !model.isActive, !model.settings.keepRefreshing {
      Button {
        model.start()
      } label: {
        Label(model.phase == .finished ? "Run again" : "Start", systemImage: "play.fill").frame(maxWidth: .infinity)
      }
      .buttonStyle(.glassProminent)
      .keyboardShortcut(.defaultAction)
    } else {
      Button {
        model.pauseByUser()
      } label: {
        Label("Pause", systemImage: "pause.fill").frame(maxWidth: .infinity)
      }
      .buttonStyle(.glassProminent)
      .keyboardShortcut(.defaultAction)
      .disabled(model.phase == .draining)
      .help("Stop starting boards, and stay stopped until you press Resume. Boards already running finish.")
    }
  }
}
