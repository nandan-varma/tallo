import AppKit
import SwiftUI
import TalloSweepKit

/// A small capsule value: the popover's numbers without a caption sentence.
struct ValuePill: View {
  let text: String
  var symbol: String?
  var tint: Color = .primary
  var fill: Color?
  var horizontalPadding: CGFloat = 8

  var body: some View {
    HStack(spacing: 4) {
      if let symbol {
        Image(systemName: symbol).font(.caption2.weight(.semibold)).symbolRenderingMode(.hierarchical)
      }
      Text(text).font(.caption.weight(.medium)).monospacedDigit().lineLimit(1)
    }
    .fixedSize(horizontal: true, vertical: false)
    .foregroundStyle(tint)
    .padding(.horizontal, horizontalPadding)
    .padding(.vertical, 3)
    .background {
      if let fill {
        Capsule().fill(fill)
      } else {
        Capsule().fill(.quaternary.opacity(0.55))
      }
    }
  }
}

/// A slim capsule progress bar. Drawn from the value only: no implicit animation on every read.
struct CapsuleProgress: View {
  let value: Double
  var tint: Color = .accentColor
  var height: CGFloat = 6

  var body: some View {
    GeometryReader { geometry in
      ZStack(alignment: .leading) {
        Capsule().fill(.quaternary.opacity(0.55))
        Capsule()
          .fill(tint)
          .frame(width: max(0, min(1, value)) * geometry.size.width)
      }
    }
    .frame(height: height)
    .accessibilityHidden(true)
  }
}

/// A symbol, a figure and a caption, for the lane detail page.
struct Metric: View {
  let symbol: String
  let value: String
  let caption: String
  var accessibilityCaption: String?
  var tint: Color = .primary

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack(spacing: 4) {
        Image(systemName: symbol)
          .font(.caption2.weight(.semibold))
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(.secondary)
        Text(value)
          .font(.callout.weight(.semibold))
          .monospacedDigit()
          .foregroundStyle(tint)
          .lineLimit(1)
          .minimumScaleFactor(0.8)
      }
      Text(caption).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(accessibilityCaption ?? caption)
    .accessibilityValue(value)
  }
}

/// The native macOS switch in the app; a drawn stand-in only when offscreen flat rendering is on (the system switch
/// is AppKit-backed and cannot be snapshotted by ImageRenderer).
struct PopoverSwitchToggleStyle: ToggleStyle {
  @Environment(\.flatGlassRendering) private var flat
  @Environment(\.isEnabled) private var isEnabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    Group {
      if flat {
        drawnSwitch(configuration)
      } else {
        Toggle(isOn: configuration.$isOn) { configuration.label }
          .toggleStyle(.switch)
          .controlSize(.small)
      }
    }
  }

  private func drawnSwitch(_ configuration: Configuration) -> some View {
    HStack(spacing: 8) {
      configuration.label
      Spacer(minLength: 8)
      Button {
        let change = { configuration.isOn.toggle() }
        if reduceMotion { change() } else { withAnimation(.smooth(duration: 0.18)) { change() } }
      } label: {
        ZStack(alignment: .leading) {
          Capsule()
            .fill(configuration.isOn ? Color.accentColor : Color.secondary.opacity(0.28))
            .frame(width: 34, height: 20)
          Circle()
            .fill(Color.white)
            .frame(width: 16, height: 16)
            .padding(2)
            .offset(x: configuration.isOn ? 14 : 0)
            .overlay(Circle().strokeBorder(.black.opacity(0.08)).padding(2))
        }
      }
      .buttonStyle(.plain)
      .disabled(!isEnabled)
      .accessibilityHidden(true)
    }
    .opacity(isEnabled ? 1 : 0.5)
    .accessibilityRepresentation {
      Toggle(isOn: configuration.$isOn) { configuration.label }
        .toggleStyle(.switch)
    }
  }
}

/// A subpage header with a back chevron instead of NavigationStack chrome.
struct SubpageHeader<Trailing: View>: View {
  let title: String
  let back: () -> Void
  let trailing: Trailing

  init(title: String, back: @escaping () -> Void, @ViewBuilder trailing: () -> Trailing) {
    self.title = title
    self.back = back
    self.trailing = trailing()
  }

  var body: some View {
    HStack(spacing: 8) {
      Button(action: back) {
        Image(systemName: "chevron.left")
          .font(.system(size: 12, weight: .semibold))
          .frame(width: 24, height: 24)
          .contentShape(.circle)
          .background(.quaternary.opacity(0.5), in: .circle)
      }
      .buttonStyle(.plain)
      .help("Back")
      .accessibilityLabel("Back")
      Text(title).font(.title3.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.85)
      Spacer(minLength: 4)
      trailing
    }
  }
}

extension SubpageHeader where Trailing == EmptyView {
  init(title: String, back: @escaping () -> Void) {
    self.init(title: title, back: back, trailing: { EmptyView() })
  }
}

/// One coloured slice of a freshness ring.
struct AgeRingSegment: Identifiable {
  let id: String
  let tint: Color
  let from: CGFloat
  let to: CGFloat
}

/// The five age groups of `Freshness.Buckets` as ring slices, with a small gap between slices.
func ageRingSegments(_ buckets: Freshness.Buckets) -> [AgeRingSegment] {
  let groups: [(String, Int, Color)] = [
    ("fresh", buckets.lt1d + buckets.d1to3, .green),
    ("aging", buckets.d3to7 + buckets.d7to10, .yellow),
    ("at risk", buckets.d10to14, .orange),
    ("stale", buckets.d14plus, .red),
    ("never", buckets.never, .gray),
  ]
  let shown = groups.filter { $0.1 > 0 }
  let total = shown.reduce(0) { $0 + $1.1 }
  guard total > 0 else { return [] }
  let gap: CGFloat = shown.count > 1 ? 0.004 : 0
  var cursor: CGFloat = 0
  return shown.enumerated().map { _, group in
    let fraction = CGFloat(group.1) / CGFloat(total)
    let start = cursor
    let end = cursor + fraction
    cursor = end
    let trim = min(gap, fraction / 4)
    return AgeRingSegment(id: group.0, tint: group.2, from: start + trim, to: max(start + trim, end - trim))
  }
}

/// The five age counts in order, for accessibility and tooltips.
func ageBucketCounts(_ buckets: Freshness.Buckets) -> [(name: String, count: Int)] {
  [
    ("fresh", buckets.lt1d + buckets.d1to3),
    ("aging", buckets.d3to7 + buckets.d7to10),
    ("at risk", buckets.d10to14),
    ("stale", buckets.d14plus),
    ("never", buckets.never),
  ]
}

/// True only in the offscreen render tests: `ImageRenderer` drops views using Liquid Glass on macOS 27, so the
/// snapshot renders the same layout with flat material surfaces instead. The app never sets this.
private struct FlatGlassRenderingKey: EnvironmentKey {
  static let defaultValue = false
}

extension EnvironmentValues {
  var flatGlassRendering: Bool {
    get { self[FlatGlassRenderingKey.self] }
    set { self[FlatGlassRenderingKey.self] = newValue }
  }
}

/// Groups glass controls in a `GlassEffectContainer`; in flat snapshot rendering it is just its content.
struct GlassGroup<Content: View>: View {
  var spacing: CGFloat?
  @ViewBuilder var content: () -> Content
  @Environment(\.flatGlassRendering) private var flat

  var body: some View {
    if flat {
      content()
    } else {
      GlassEffectContainer(spacing: spacing) { content() }
    }
  }
}

extension View {
  /// The native Liquid Glass surface, or a flat material surface in offscreen snapshots. `tint` is applied in both.
  func popoverGlass(tint: Color? = nil, interactive: Bool = true, in shape: some Shape) -> some View {
    modifier(PopoverGlassModifier(shape: shape, tint: tint, interactive: interactive))
  }

  /// A native glass button (round or capsule), or its flat snapshot stand-in.
  func popoverGlassButton(prominent: Bool = false, circle: Bool = true) -> some View {
    modifier(PopoverGlassButtonModifier(prominent: prominent, circle: circle))
  }

  /// The popover's grouped background: a quiet rounded panel.
  func panel(padding: CGFloat = 12, cornerRadius: CGFloat = 16) -> some View {
    self.padding(padding)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(.quaternary.opacity(0.35), in: .rect(cornerRadius: cornerRadius))
  }

  /// Tells `report` whether this view's window is actually on screen (not merely created). A menu-bar window stays
  /// alive after it closes, so `onAppear` alone cannot say when nobody is looking.
  func onScreenChange(_ report: @escaping (Bool) -> Void) -> some View {
    background(OnScreenReporter(report: report).frame(width: 0, height: 0))
  }
}

private struct PopoverGlassModifier<S: Shape>: ViewModifier {
  let shape: S
  let tint: Color?
  let interactive: Bool
  @Environment(\.flatGlassRendering) private var flat

  func body(content: Content) -> some View {
    if flat {
      content
        .background {
          shape.fill(.ultraThinMaterial)
            .overlay {
              if let tint { shape.fill(tint) }
            }
        }
        .overlay { shape.stroke(.primary.opacity(0.08), lineWidth: 0.5) }
    } else {
      content.glassEffect(.regular.tint(tint).interactive(interactive), in: shape)
    }
  }
}

private struct PopoverGlassButtonModifier: ViewModifier {
  let prominent: Bool
  let circle: Bool
  @Environment(\.flatGlassRendering) private var flat

  func body(content: Content) -> some View {
    if flat {
      if circle {
        content
          .buttonStyle(.plain)
          .foregroundStyle(prominent ? Color.white : Color.primary)
          .background {
            if prominent {
              Circle().fill(Color.accentColor)
            } else {
              Circle().fill(.ultraThinMaterial)
            }
          }
          .overlay { Circle().strokeBorder(.primary.opacity(prominent ? 0 : 0.08), lineWidth: 0.5) }
      } else {
        content
          .buttonStyle(.plain)
          .font(.caption.weight(.medium))
          .padding(.horizontal, 9)
          .padding(.vertical, 4)
          .background(.ultraThinMaterial, in: .capsule)
          .overlay { Capsule().strokeBorder(.primary.opacity(0.08), lineWidth: 0.5) }
      }
    } else if prominent {
      content.buttonStyle(.glassProminent).buttonBorderShape(circle ? .circle : .capsule)
    } else {
      content.buttonStyle(.glass).buttonBorderShape(circle ? .circle : .capsule)
    }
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
