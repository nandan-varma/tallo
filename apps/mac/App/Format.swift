import Foundation

/// Numbers and times the way the menu shows them.
enum Format {
  /// `2d 4h`, `5h 38m`, `12m`, `45s`.
  static func duration(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded()))
    if total >= 48 * 3600 {
      let (d, h) = (total / 86_400, total % 86_400 / 3600)
      return h > 0 ? "\(d)d \(h)h" : "\(d)d"
    }
    let (h, m, s) = (total / 3600, total % 3600 / 60, total % 60)
    if h > 0 { return m > 0 ? "\(h)h \(m)m" : "\(h)h" }
    if m > 0 { return "\(m)m" }
    return "\(s)s"
  }

  /// How old something is, in words: `under a minute`, `12 min`, `5h 38m`, `2d 4h`.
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

  /// A share as a whole percent, rounded down so `100%` means every one: `0.996` is `99%`.
  static func percent(_ fraction: Double) -> String {
    // The epsilon keeps exact shares whole: 0.29 * 100 is 28.999999999999996 in binary.
    "\(min(100, Int((max(0, min(1, fraction)) * 100 + 1e-9).rounded(.down))))%"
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

  /// A time ahead, as a person says it: `6:40 PM`, `tomorrow 6:40 AM`, `Fri 6:40 AM`.
  static func when(_ date: Date, now: Date = .now) -> String {
    let calendar = Calendar.current
    let time = date.formatted(date: .omitted, time: .shortened)
    if calendar.isDate(date, inSameDayAs: now) { return time }
    if let tomorrow = calendar.date(byAdding: .day, value: 1, to: now), calendar.isDate(date, inSameDayAs: tomorrow) {
      return "tomorrow \(time)"
    }
    return date.formatted(.dateTime.weekday(.abbreviated).hour().minute())
  }

  /// A setting in hours: `12 h`, `2 days`, `1 day 12 h`.
  static func hours(_ hours: Int) -> String {
    if hours < 24 || hours % 24 != 0 && hours < 48 { return "\(hours) h" }
    let (days, rest) = (hours / 24, hours % 24)
    let dayText = days == 1 ? "1 day" : "\(days) days"
    return rest == 0 ? dayText : "\(dayText) \(rest) h"
  }

  /// A setting in minutes: `30 min`, `1h 30m`.
  static func minutes(_ minutes: Int) -> String {
    minutes < 60 ? "\(minutes) min" : duration(Double(minutes) * 60)
  }

  /// `about 57 min`, `about 2h 10m`, for the sweep's own estimate in minutes.
  static func eta(minutes: Int) -> String {
    minutes < 90 ? "\(minutes) min" : duration(Double(minutes) * 60)
  }
}
