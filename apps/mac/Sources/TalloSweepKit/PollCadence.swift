import Foundation

/// How often the app reads the sweep's files. Reading is cheap, but waking every two seconds all day is not: the app
/// reads quickly only while someone looks or a pass runs, slowly otherwise, and not at all while the Mac sleeps.
public enum PollCadence {
  /// Seconds until the next read, or nil to stop until something wakes the loop (the Mac woke, the popover opened).
  /// - Parameters:
  ///   - visible: the popover or the dashboard window is on screen.
  ///   - active: a pass runs or is starting.
  ///   - asleep: the Mac is going to sleep or asleep.
  ///   - nextEvent: something scheduled (the next pass), so the read that starts it is not late.
  public static func interval(visible: Bool, active: Bool, asleep: Bool, nextEvent: TimeInterval? = nil) -> TimeInterval? {
    guard !asleep else { return nil }
    let base: TimeInterval =
      switch (visible, active) {
      case (true, true): 2
      case (true, false), (false, true): 5
      case (false, false): 60
      }
    guard let nextEvent else { return base }
    return min(base, max(1, nextEvent))
  }

  /// How much later than asked a read may happen, so macOS can batch it with other wake-ups.
  public static func tolerance(for interval: TimeInterval) -> TimeInterval { interval * 0.2 }
}
