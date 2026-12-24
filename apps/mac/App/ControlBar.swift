import SwiftUI
import TalloSweepKit

/// The hero's round glass controls: Pause/Resume/Start as the prominent button, Stop or Refresh Now beside it, and the
/// compact Auto chip for Keep refreshing.
struct HeroControls: View {
  @Bindable var model: SweepModel

  private var userPaused: Bool { model.pause.reasons.contains(.user) }

  /// The last start failed: nothing runs until the owner tries again.
  private var failed: Bool {
    if case .failed = model.phase { true } else { false }
  }

  var body: some View {
    GlassGroup(spacing: 8) {
      HStack(spacing: 8) {
        primary
        secondary
        Spacer(minLength: 0)
        autoToggle
      }
    }
  }

  @ViewBuilder private var primary: some View {
    if userPaused {
      Button {
        model.resumeByUser()
      } label: {
        Image(systemName: "play.fill")
          .font(.system(size: 16, weight: .semibold))
          .frame(width: 44, height: 44)
      }
      .popoverGlassButton(prominent: true)
      .keyboardShortcut(.defaultAction)
      .help("Resume. Start refreshing again.")
      .accessibilityLabel("Resume")
      .accessibilityHint("Start refreshing again.")
    } else if !model.isActive, !model.settings.keepRefreshing || failed {
      Button {
        model.start()
      } label: {
        Image(systemName: failed ? "arrow.clockwise" : "play.fill")
          .font(.system(size: 16, weight: .semibold))
          .frame(width: 44, height: 44)
      }
      .popoverGlassButton(prominent: true)
      .keyboardShortcut(.defaultAction)
      .help(failed ? "Try Again. Run one pass over every board that is due." : "Start. Run one pass over every board that is due.")
      .accessibilityLabel(failed ? "Try Again" : "Start")
      .accessibilityHint("Run one pass over every board that is due.")
    } else {
      Button {
        model.pauseByUser()
      } label: {
        Image(systemName: "pause.fill")
          .font(.system(size: 16, weight: .semibold))
          .frame(width: 44, height: 44)
      }
      .popoverGlassButton(prominent: true)
      .keyboardShortcut(.defaultAction)
      .disabled(model.phase == .draining)
      .help(
        "Pause. Stop starting boards, and stay paused until you press Resume, even after a restart. Boards already running finish."
      )
      .accessibilityLabel("Pause")
      .accessibilityHint("Stop starting boards, and stay paused until you press Resume, even after a restart. Boards already running finish.")
    }
  }

  @ViewBuilder private var secondary: some View {
    if model.phase == .draining {
      roundSecondary(symbol: "stop.fill", label: "Stop Now", help: "End the pass at once instead of waiting for the boards in flight.") {
        model.stop()
      }
    } else if model.isActive {
      roundSecondary(symbol: "stop.fill", label: "Stop", help: "End this pass once the boards in flight finish. The next pass picks up the rest.") {
        model.stop()
      }
    } else if model.canRefreshNow {
      roundSecondary(symbol: "arrow.clockwise", label: "Refresh Now", help: "Start the next pass now instead of waiting (⌘R).") {
        model.start()
      }
    }
  }

  private func roundSecondary(symbol: String, label: String, help: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Image(systemName: symbol)
        .font(.system(size: 13, weight: .semibold))
        .frame(width: 34, height: 34)
    }
    .popoverGlassButton()
    .help(help)
    .accessibilityLabel(label)
    .accessibilityHint(help)
  }

  private var autoToggle: some View {
    Toggle(isOn: $model.settings.keepRefreshing) {
      HStack(spacing: 4) {
        Image(systemName: "infinity").font(.caption.weight(.semibold)).symbolRenderingMode(.hierarchical)
        Text("Auto").font(.caption.weight(.semibold)).lineLimit(1)
      }
      .fixedSize()
    }
    .toggleStyle(AutoToggleStyle())
    .help(autoHelp)
    .accessibilityLabel("Keep refreshing")
    .accessibilityValue(model.settings.keepRefreshing ? "On" : "Off")
    .accessibilityHint(autoHelp)
  }

  private var autoHelp: String {
    let batch = "\(model.settings.batchBoards) boards are due, or one has waited \(Format.hours(model.settings.maxWaitHours))"
    if model.settings.keepRefreshing {
      return "Keep refreshing is on: a pass starts when \(batch). Turn off to run passes only when you press Start."
    }
    return "Keep refreshing is off: passes run only when you press Start. Turn on to start a pass when \(batch)."
  }
}

/// The compact Auto chip: a glass capsule that tints when Keep refreshing is on.
private struct AutoToggleStyle: ToggleStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    Button {
      let change = { configuration.isOn.toggle() }
      if reduceMotion { change() } else { withAnimation(.smooth(duration: 0.18)) { change() } }
    } label: {
      configuration.label
        .foregroundStyle(configuration.isOn ? .primary : .secondary)
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .frame(minHeight: 28)
        .contentShape(.capsule)
        .popoverGlass(tint: configuration.isOn ? Color.accentColor.opacity(0.26) : nil, in: .capsule)
    }
    .buttonStyle(.plain)
    .accessibilityRepresentation {
      Toggle(isOn: configuration.$isOn) { configuration.label }
        .toggleStyle(.switch)
    }
  }
}

extension SweepModel {
  /// The hero's Refresh Now (and ⌘R) is offered only between passes while Keep refreshing is on and nothing failed.
  var canRefreshNow: Bool {
    if case .failed = phase { return false }
    if pause.reasons.contains(.user) { return false }
    if phase == .draining { return false }
    return settings.keepRefreshing && !isActive
  }
}
