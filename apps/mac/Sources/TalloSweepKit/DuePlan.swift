import Foundation

/// `plan.json`, written by `tallo sweep start --dry-run`: for every lane, how many boards a pass would take at each
/// hour from `hours` hours ago to `hours` hours ahead, by the runner's own rules (stale horizon per lane, the
/// server's back-off after a failed run, the back-off for empty boards, skipped boards). The app plans passes from it
/// without asking anything else.
public struct DuePlan: Decodable, Equatable, Sendable {
  public var updatedAt: Date
  public var staleHours: Int
  public var heavyStaleHours: Int?
  /// The plan covers `-hours ... +hours` around `updatedAt`, one entry per hour.
  public var hours: Int
  public var lanes: [String: Lane]

  public struct Lane: Decodable, Equatable, Sendable {
    /// Boards due at `updatedAt + (index - hours)` hours. Index `hours` is "due now".
    public var dueAt: [Int]
    /// At each hour, the longest any board due then has been due without a break (from the window's start at most).
    public var waitedAt: [Int]
    public var heavy: Bool?

    public init(dueAt: [Int], waitedAt: [Int]? = nil, heavy: Bool? = nil) {
      self.dueAt = dueAt
      self.waitedAt = waitedAt ?? Array(repeating: 0, count: dueAt.count)
      self.heavy = heavy
    }
  }

  public static func decode(_ data: Data) throws -> DuePlan {
    try SweepJSON.decoder.decode(DuePlan.self, from: data)
  }

  /// Boards due at each hour, summed over `lanes` (nil: every lane; empty: none).
  public func counts(lanes chosen: [String]?) -> [Int] {
    let picked = chosen.map { $0.compactMap { lanes[$0] } } ?? Array(lanes.values)
    var total = Array(repeating: 0, count: 2 * hours + 1)
    for lane in picked {
      for (i, n) in lane.dueAt.prefix(total.count).enumerated() { total[i] += n }
    }
    return total
  }

  /// Boards due now in `lanes`.
  public func dueNow(lanes chosen: [String]?) -> Int { counts(lanes: chosen)[hours] }

  /// Why a pass starts when it does.
  public enum Trigger: Equatable, Sendable {
    /// Enough boards are due to be worth a pass.
    case batch
    /// A due board has waited as long as it may.
    case waited
  }

  /// The first hour from now (0 is now) at which a pass is worth starting: when `batch` boards are due, or when the
  /// board due longest has waited `maxWait` hours. Nil when neither happens within the plan.
  public func start(lanes chosen: [String]?, batch: Int, maxWait: Int) -> (hour: Int, boards: Int, trigger: Trigger)? {
    let counts = counts(lanes: chosen)
    let picked = chosen.map { $0.compactMap { lanes[$0] } } ?? Array(lanes.values)
    for index in hours..<counts.count where counts[index] > 0 {
      if counts[index] >= max(1, batch) { return (index - hours, counts[index], .batch) }
      let waited = picked.map { $0.waitedAt.indices.contains(index) ? $0.waitedAt[index] : 0 }.max() ?? 0
      if waited >= maxWait { return (index - hours, counts[index], .waited) }
    }
    return nil
  }
}
