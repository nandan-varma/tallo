import AppKit
import SwiftUI

/// A section title in the popover.
struct SectionHeader: View {
  let title: String
  var trailing: String?

  var body: some View {
    HStack(alignment: .firstTextBaseline) {
      Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
      Spacer()
      if let trailing { Text(trailing).font(.caption).foregroundStyle(.tertiary).monospacedDigit() }
    }
    .accessibilityAddTraits(.isHeader)
  }
}

/// A small figure with its caption underneath, for the pass numbers.
struct Stat: View {
  let value: String
  let caption: String
  var tint: Color = .primary

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(value).font(.callout.weight(.semibold)).monospacedDigit().foregroundStyle(tint)
        .lineLimit(1).minimumScaleFactor(0.8)
      Text(caption).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
  }
}

/// A short capsule label: Off, Held.
struct Tag: View {
  let text: String
  var tint: Color = .secondary

  init(_ text: String, tint: Color = .secondary) {
    self.text = text
    self.tint = tint
  }

  var body: some View {
    Text(text).font(.caption2.weight(.medium)).foregroundStyle(tint)
      .padding(.horizontal, 6).padding(.vertical, 1)
      .background(.quaternary, in: .capsule)
  }
}

extension View {
  /// The popover's grouped background: a quiet rounded panel.
  func panel(padding: CGFloat = 12) -> some View {
    self.padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.quaternary.opacity(0.45), in: .rect(cornerRadius: 14))
  }

  /// Tells `report` whether this view's window is actually on screen (not merely created). A menu-bar window stays
  /// alive after it closes, so `onAppear` alone cannot say when nobody is looking.
  func onScreenChange(_ report: @escaping (Bool) -> Void) -> some View {
    background(OnScreenReporter(report: report).frame(width: 0, height: 0))
  }
}

private struct OnScreenReporter: NSViewRepresentable {
  let report: (Bool) -> Void

  func makeNSView(context: Context) -> ReporterView { ReporterView(report: report) }
  func updateNSView(_ view: ReporterView, context: Context) { view.report = report }
  static func dismantleNSView(_ view: ReporterView, coordinator: ()) { view.detach() }

  final class ReporterView: NSView {
    var report: (Bool) -> Void
    private var observer: (any NSObjectProtocol)?
    private var onScreen = false
    /// SwiftUI has removed the view: a notification still queued must not count it as on screen again.
    private var detached = false

    init(report: @escaping (Bool) -> Void) {
      self.report = report
      super.init(frame: .zero)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidMoveToWindow() {
      super.viewDidMoveToWindow()
      if let observer { NotificationCenter.default.removeObserver(observer) }
      observer = nil
      guard let window, !detached else { return set(false) }
      observer = NotificationCenter.default.addObserver(
        forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.update() }
      }
      update()
    }

    func detach() {
      detached = true
      if let observer { NotificationCenter.default.removeObserver(observer) }
      observer = nil
      set(false)
    }

    private func update() { set(!detached && window?.occlusionState.contains(.visible) == true) }

    private func set(_ visible: Bool) {
      guard visible != onScreen else { return }
      onScreen = visible
      report(visible)
    }
  }
}
