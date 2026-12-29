import Foundation

/// How old the catalogue is: `freshness.json`, written by the runner from the board states it already fetches.
///
/// Tallo hides a board's postings after 14 days without a complete listing, so 10 days is the warning line.
/// Ages are worked out from the instants here against the clock, so they stay right between the runner's writes.
public struct Freshness: Decodable, Equatable, Sendable {
  public var updatedAt: Date
  /// Boards counted: not skipped, not dead, and on a platform some lane collects.
  public var total: Int
  public var oldestCompletedAt: Date?
  /// The 90th-percentile completion time: 90% of boards completed at or after it (never-completed counts as oldest).
  public var p90CompletedAt: Date?
  /// True when the file carried `p90CompletedAt` (even null); older files lack the key and fall back to oldest.
  private var p90Recorded = false
  public var medianCompletedAt: Date?
  public var buckets: Buckets
  /// Boards whose last attempt failed or was partial, or that never completed.
  public var failing: Int = 0
  /// An upper bound on the boards a pass started at `updatedAt` would take.
  public var dueNow: Int
  public var staleHours: Int
  public var skipped: Int
  public var dead: Int
  /// Boards on a platform no lane collects: only `tallo sync` by hand can refresh them.
  public var unlaned: Int
  public var lanes: [String: LaneFreshness]

  public struct Buckets: Decodable, Equatable, Sendable {
    public var lt1d = 0
    public var d1to3 = 0
    public var d3to7 = 0
    public var d7to10 = 0
    public var d10to14 = 0
    public var d14plus = 0
    public var never = 0

    public init() {}
    public init(lt1d: Int = 0, d1to3: Int = 0, d3to7: Int = 0, d7to10: Int = 0, d10to14: Int = 0, d14plus: Int = 0, never: Int = 0) {
      (self.lt1d, self.d1to3, self.d3to7, self.d7to10, self.d10to14, self.d14plus, self.never) =
        (lt1d, d1to3, d3to7, d7to10, d10to14, d14plus, never)
    }
    public init(from decoder: any Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      lt1d = try c.decodeIfPresent(Int.self, forKey: .lt1d) ?? 0
      d1to3 = try c.decodeIfPresent(Int.self, forKey: .d1to3) ?? 0
      d3to7 = try c.decodeIfPresent(Int.self, forKey: .d3to7) ?? 0
      d7to10 = try c.decodeIfPresent(Int.self, forKey: .d7to10) ?? 0
      d10to14 = try c.decodeIfPresent(Int.self, forKey: .d10to14) ?? 0
      d14plus = try c.decodeIfPresent(Int.self, forKey: .d14plus) ?? 0
      never = try c.decodeIfPresent(Int.self, forKey: .never) ?? 0
    }
    enum CodingKeys: String, CodingKey { case lt1d, d1to3, d3to7, d7to10, d10to14, d14plus, never }

    /// Boards close to being hidden: 10 days or more, or never completed is counted apart.
    public var tenDaysOrOlder: Int { d10to14 + d14plus }

    /// Every board counted, never-completed included.
    public var count: Int { lt1d + d1to3 + d3to7 + d7to10 + d10to14 + d14plus + never }

    /// The share of boards completed in the last 24 hours, the sweep's daily goal. Nil with no boards.
    public var todayFraction: Double? { count > 0 ? Double(lt1d) / Double(count) : nil }
  }

  public struct LaneFreshness: Decodable, Equatable, Sendable {
    public var total: Int
    public var oldestCompletedAt: Date?
    public var p90CompletedAt: Date?
    private var p90Recorded = false
    public var buckets: Buckets
    public var failing: Int

    public init(
      total: Int = 0, oldestCompletedAt: Date? = nil, p90CompletedAt: Date? = nil, buckets: Buckets = Buckets(),
      failing: Int = 0
    ) {
      self.total = total
      self.oldestCompletedAt = oldestCompletedAt
      self.p90CompletedAt = p90CompletedAt
      self.p90Recorded = p90CompletedAt != nil
      self.buckets = buckets
      self.failing = failing
    }

    public init(from decoder: any Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      total = try c.decodeIfPresent(Int.self, forKey: .total) ?? 0
      oldestCompletedAt = try c.decodeIfPresent(Date.self, forKey: .oldestCompletedAt)
      p90Recorded = c.contains(.p90CompletedAt)
      p90CompletedAt = try c.decodeIfPresent(Date.self, forKey: .p90CompletedAt)
      buckets = try c.decodeIfPresent(Buckets.self, forKey: .buckets) ?? Buckets()
      failing = try c.decodeIfPresent(Int.self, forKey: .failing) ?? 0
    }
    enum CodingKeys: String, CodingKey { case total, oldestCompletedAt, p90CompletedAt, buckets, failing }

    /// The robust freshness age: 90% of boards are at least this fresh. Older files without the key fall back to the
    /// oldest; an explicit null in a new file means fewer than 90% have completed and stays nil.
    public func p90Age(now: Date = .now) -> TimeInterval? {
      (p90Recorded ? p90CompletedAt : oldestCompletedAt).map { max(0, now.timeIntervalSince($0)) }
    }

    public var p90IsRecorded: Bool { p90Recorded }
    public func oldestAge(now: Date = .now) -> TimeInterval? {
      oldestCompletedAt.map { max(0, now.timeIntervalSince($0)) }
    }
  }

  /// Every key but the time of writing may be missing; a missing count is zero.
  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? .distantPast
    total = try c.decodeIfPresent(Int.self, forKey: .total) ?? 0
    oldestCompletedAt = try c.decodeIfPresent(Date.self, forKey: .oldestCompletedAt)
    p90Recorded = c.contains(.p90CompletedAt)
    p90CompletedAt = try c.decodeIfPresent(Date.self, forKey: .p90CompletedAt)
    medianCompletedAt = try c.decodeIfPresent(Date.self, forKey: .medianCompletedAt)
    buckets = try c.decodeIfPresent(Buckets.self, forKey: .buckets) ?? Buckets()
    failing = try c.decodeIfPresent(Int.self, forKey: .failing) ?? 0
    dueNow = try c.decodeIfPresent(Int.self, forKey: .dueNow) ?? 0
    staleHours = try c.decodeIfPresent(Int.self, forKey: .staleHours) ?? 20
    skipped = try c.decodeIfPresent(Int.self, forKey: .skipped) ?? 0
    dead = try c.decodeIfPresent(Int.self, forKey: .dead) ?? 0
    unlaned = try c.decodeIfPresent(Int.self, forKey: .unlaned) ?? 0
    lanes = try c.decodeIfPresent([String: LaneFreshness].self, forKey: .lanes) ?? [:]
  }
  enum CodingKeys: String, CodingKey {
    case updatedAt, total, oldestCompletedAt, p90CompletedAt, medianCompletedAt, buckets, dueNow, staleHours, skipped,
      dead, unlaned, failing, lanes
  }

  public static func decode(_ data: Data) throws -> Freshness {
    try SweepJSON.decoder.decode(Freshness.self, from: data)
  }

  /// How long ago the oldest board was last completed, i.e. since when every board has been completed at least once.
  /// Nil when no board ever completed.
  public func oldestAge(now: Date = .now) -> TimeInterval? {
    oldestCompletedAt.map { max(0, now.timeIntervalSince($0)) }
  }

  /// The 90th-percentile age: 90% of boards were completed at or after this instant. Older files without the key
  /// fall back to oldest; an explicit null means fewer than 90% have completed and is not replaced.
  public func p90Age(now: Date = .now) -> TimeInterval? {
    (p90Recorded ? p90CompletedAt : oldestCompletedAt).map { max(0, now.timeIntervalSince($0)) }
  }

  public var p90IsRecorded: Bool { p90Recorded }

  public func medianAge(now: Date = .now) -> TimeInterval? {
    medianCompletedAt.map { max(0, now.timeIntervalSince($0)) }
  }

  /// Tallo hides postings of a board 14 days after its last complete listing.
  public static let warnAfter: TimeInterval = 10 * 86_400

  /// True when 90% of boards are at the warning line.
  public func isOverdue(now: Date = .now) -> Bool { (p90Age(now: now) ?? 0) >= Self.warnAfter }
}

/// One board in `boards-index.json`.
public struct BoardEntry: Decodable, Equatable, Identifiable, Sendable {
  public var id: String { source }
  public var source: String
  public var lane: String?
  public var lastCompletedAt: Date?
  public var status: String?
  public var pinned: Bool
  public var skipped: Bool
  public var dead: Bool

  public init(
    source: String, lane: String? = nil, lastCompletedAt: Date? = nil, status: String? = nil, pinned: Bool = false,
    skipped: Bool = false, dead: Bool = false
  ) {
    (self.source, self.lane, self.lastCompletedAt, self.status) = (source, lane, lastCompletedAt, status)
    (self.pinned, self.skipped, self.dead) = (pinned, skipped, dead)
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    source = try c.decode(String.self, forKey: .source)
    lane = try c.decodeIfPresent(String.self, forKey: .lane)
    lastCompletedAt = try c.decodeIfPresent(Date.self, forKey: .lastCompletedAt)
    status = try c.decodeIfPresent(String.self, forKey: .status)
    pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
    skipped = try c.decodeIfPresent(Bool.self, forKey: .skipped) ?? false
    dead = try c.decodeIfPresent(Bool.self, forKey: .dead) ?? false
  }
  enum CodingKeys: String, CodingKey { case source, lane, lastCompletedAt, status, pinned, skipped, dead }

  public static func decodeList(_ data: Data) throws -> [BoardEntry] {
    try SweepJSON.decoder.decode([BoardEntry].self, from: data)
  }

  /// The board without its platform prefix.
  public var name: String { source.split(separator: ":", maxSplits: 1).last.map(String.init) ?? source }
  public var platform: String { source.split(separator: ":", maxSplits: 1).first.map(String.init) ?? "" }

  public func age(now: Date = .now) -> TimeInterval? { lastCompletedAt.map { max(0, now.timeIntervalSince($0)) } }

  /// Failed at its last try, or never completed.
  public var isFailed: Bool { status == "failed" || status == "partial" }
}
