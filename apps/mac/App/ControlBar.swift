import SwiftUI

/// The one thing to do now, large (Pause, Resume or Start), with Stop or Refresh now beside it, and the switch that
/// keeps passes coming.
struct ControlBar: View {
  @Bindable var model: SweepModel

  private var userPaused: Bool { model.pause.reasons.contains(.user) }

  /// The last start failed: nothing runs until the owner tries again.
  private var failed: Bool {
    if case .failed = model.phase { true } else { false }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      GlassEffectContainer(spacing: 8) {
        HStack(spacing: 8) {
          primary
          secondary
        }
        .controlSize(.large)
      }
      Toggle(isOn: $model.settings.keepRefreshing) {
        VStack(alignment: .leading, spacing: 1) {
          Text("Keep refreshing")
          Text(
            model.settings.keepRefreshing
              ? "A pass starts when \(model.settings.batchBoards) boards are due, or one has waited \(Format.hours(model.settings.maxWaitHours))."
              : "Passes run only when you press Start."
          )
          .font(.caption).foregroundStyle(.secondary)
        }
      }
      .toggleStyle(.switch)
      .controlSize(.small)
      .padding(.horizontal, 2)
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
    } else if !model.isActive, !model.settings.keepRefreshing || failed {
      Button {
        model.start()
      } label: {
        Label(failed ? "Try Again" : "Start", systemImage: failed ? "arrow.clockwise" : "play.fill")
          .frame(maxWidth: .infinity)
      }
      .buttonStyle(.glassProminent)
      .keyboardShortcut(.defaultAction)
      .help("Run one pass over every board that is due.")
    } else {
      Button {
        model.pauseByUser()
      } label: {
        Label("Pause", systemImage: "pause.fill").frame(maxWidth: .infinity)
      }
      .buttonStyle(.glassProminent)
      .keyboardShortcut(.defaultAction)
      .disabled(model.phase == .draining)
      .help("Stop starting boards, and stay paused until you press Resume, even after a restart. Boards already running finish.")
    }
  }

  @ViewBuilder private var secondary: some View {
    if model.phase == .draining {
      Button {
        model.stop()
      } label: {
        Label("Stop Now", systemImage: "stop.fill")
      }
      .buttonStyle(.glass)
      .help("End the pass at once instead of waiting for the boards in flight.")
    } else if model.isActive {
      Button {
        model.stop()
      } label: {
        Label("Stop", systemImage: "stop.fill")
      }
      .buttonStyle(.glass)
      .help("End this pass once the boards in flight finish. The next pass picks up the rest.")
    } else if !userPaused, model.settings.keepRefreshing, !failed {
      Button {
        model.start()
      } label: {
        Label("Refresh Now", systemImage: "arrow.clockwise")
      }
      .buttonStyle(.glass)
      .keyboardShortcut("r")
      .help("Start the next pass now instead of waiting (⌘R).")
    }
  }
}
