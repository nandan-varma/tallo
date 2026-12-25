import Foundation

/// When the app starts the next pass by itself ("keep refreshing"). Pure: feed it the facts, read the decision.
///
/// A pass is expensive (a Workday board alone is about 1,450 requests), so the app does not run one for the sake of
/// it. It plans from the runner's `plan.json`: a pass starts once enough boards are due to be worth it (`batch`), or
/// once a due board has waited `maxWait` hours, and never sooner than the cooldown after the last pass. Which boards
/// are due, the stale horizons and the back-off after failures are the runner's rules; the plan only reports them.
public enum RefreshPolicy {
  public enum Decision: Equatable, Sendable {
    /// Start a pass now.
    case startNow
    /// Start one at this time, for this reason.
    case wait(until: Date, why: WaitReason)
    /// The plan is missing or out of date: look at the catalogue (one dry run) before deciding.
    case look
    /// Nothing to schedule: switched off, held, a pass is running, or a problem needs the owner first.
    case idle
  }

  public enum WaitReason: Equatable, Sendable {
    /// Resting after the last pass.
    case cooldown
    /// Until `boards` are due (the batch size is reached).
    case batch(boards: Int)
    /// Until the longest-waiting due board reaches the most it may wait.
    case waited(boards: Int)
    /// Nothing comes due within the plan; look again later.
    case nothingDue
  }

  /// How the owner wants passes grouped.
  public struct Batching: Equatable, Sendable {
    /// Lanes a pass would collect; nil: every lane.
    public var lanes: [String]?
    /// Start once this many boards are due.
    public var boards: Int
    /// …or once a due board has waited this many hours.
    public var maxWaitHours: Int
    /// The refresh horizons the plan must have been made with; a plan made with others counts other boards.
    public var staleHours: Int
    public var heavyStaleHours: Int

    public init(lanes: [String]? = nil, boards: Int, maxWaitHours: Int, staleHours: Int = 24, heavyStaleHours: Int = 24) {
      self.lanes = lanes
      self.boards = boards
      self.maxWaitHours = maxWaitHours
      self.staleHours = staleHours
      self.heavyStaleHours = heavyStaleHours
    }
  }

  /// The shortest rest between two passes.
  public static let minimumCooldown: TimeInterval = 5 * 60

  /// A plan older than this is looked at again before it decides anything.
  public static let planLifetime: TimeInterval = 60 * 60

  /// - Parameters:
  ///   - held: the sweep is held for any reason (the owner's Pause, sleep, offline, heat, battery). It is not started
  ///     into a hold; it starts when the hold lifts.
  ///   - needsOwner: a setup or launch problem. Retrying cannot fix it, so the owner starts it again by hand.
  ///   - lastEnded: when the last pass ended, if one did. A plan made before that is out of date.
  ///   - lookFailed: the last look at the catalogue failed. No pass starts from an older plan until one succeeds.
  public static func decide(
    keepRefreshing: Bool, held: Bool, needsOwner: Bool, active: Bool, lastEnded: Date?, cooldown: TimeInterval,
    plan: DuePlan?, batching: Batching, lookFailed: Bool = false, now: Date = .now
  ) -> Decision {
    guard keepRefreshing, !held, !needsOwner, !active else { return .idle }
    // Never back to back, whatever a settings file says: the cooldown is what bounds a pass that ends at once.
    let rested = lastEnded.map { $0.addingTimeInterval(max(cooldown, minimumCooldown)) }
    guard let plan, !lookFailed, now.timeIntervalSince(plan.updatedAt) < planLifetime,
      lastEnded.map({ plan.updatedAt >= $0 }) ?? true,
      plan.staleHours == batching.staleHours, (plan.heavyStaleHours ?? plan.staleHours) == batching.heavyStaleHours
    else {
      // Look once the cooldown is over: what is due depends on the pass that just ended.
      if let rested, rested > now { return .wait(until: rested, why: .cooldown) }
      return .look
    }
    guard
      let start = plan.start(lanes: batching.lanes, batch: batching.boards, maxWait: batching.maxWaitHours)
    else {
      return .wait(until: plan.updatedAt.addingTimeInterval(planLifetime), why: .nothingDue)
    }
    let at = plan.updatedAt.addingTimeInterval(Double(start.hour) * 3600)
    if let rested, rested > max(at, now) { return .wait(until: rested, why: .cooldown) }
    if at <= now { return .startNow }
    let why: WaitReason = start.trigger == .batch ? .batch(boards: start.boards) : .waited(boards: start.boards)
    // The plan is looked at again within the hour; the wait is re-decided then.
    return .wait(until: at, why: why)
  }
}
