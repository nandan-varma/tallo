import Foundation

/// Numbers and times the way the menu shows them.
enum Format {
  /// `5h 38m`, `12m`, `45s`.
  static func duration(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded()))
    let (h, m, s) = (total / 3600, total % 3600 / 60, total % 60)
    if h > 0 { return m > 0 ? "\(h)h \(m)m" : "\(h)h" }
    if m > 0 { return "\(m)m" }
    return "\(s)s"
  }

  /// How old something is, in words: `just now`, `12 min`, `5h 38m`, `2d 4h`.
  static func age(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded()))
    if total < 60 { return "under a minute" }
    if total < 3600 { return "\(total / 60) min" }
    if total < 48 * 3600 { return duration(Double(total / 60 * 60)) }
    let (d, h) = (total / 86_400, total % 86_400 / 3600)
    return h > 0 ? "\(d)d \(h)h" : "\(d)d"
  }

  /// The one-figure age for the menu bar and the board list: `<1m`, `12m`, `5h`, `2d`.
  static func shortAge(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded()))
    if total < 60 { return "<1m" }
    if total < 3600 { return "\(total / 60)m" }
    if total < 48 * 3600 { return "\(total / 3600)h" }
    return "\(total / 86_400)d"
  }

  /// `5.4M`, `143k`, `812`.
  static func count(_ value: Int) -> String {
    switch abs(value) {
    case 1_000_000...: String(format: "%.1fM", Double(value) / 1_000_000)
    case 10_000...: "\(value / 1000)k"
    case 1000...: String(format: "%.1fk", Double(value) / 1000)
    default: "\(value)"
    }
  }

  /// `about 57 min`, `about 2h 10m`, for the sweep's own estimate in minutes.
  static func eta(minutes: Int) -> String {
    minutes < 90 ? "\(minutes) min" : duration(Double(minutes) * 60)
  }
}
