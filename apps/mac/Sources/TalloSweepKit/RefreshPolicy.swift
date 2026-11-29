import Foundation

/// When the app starts the next pass by itself ("keep refreshing"). Pure: feed it the facts, read the decision.
public enum RefreshPolicy {
  public enum Decision: Equatable, Sendable {
    /// Start a pass now.
    case startNow
    /// Start one at this time.
    case wait(until: Date)
    /// Nothing to schedule: switched off, held, a pass is running, or a problem needs the owner first.
    case idle
  }

  /// - Parameters:
  ///   - held: the sweep is held for any reason (the owner's Pause, sleep, offline, heat, battery). It is not started
  ///     into a hold; it starts when the hold lifts.
  ///   - needsOwner: a setup or launch problem. Retrying cannot fix it, so the owner starts it again by hand.
  ///   - lastEnded: when the last pass ended, if one did.
  public static func decide(
    keepRefreshing: Bool, held: Bool, needsOwner: Bool, active: Bool, lastEnded: Date?, cooldown: TimeInterval,
    now: Date = .now
  ) -> Decision {
    guard keepRefreshing, !held, !needsOwner, !active else { return .idle }
    guard let lastEnded else { return .startNow }
    let due = lastEnded.addingTimeInterval(cooldown)
    return now >= due ? .startNow : .wait(until: due)
  }
}
