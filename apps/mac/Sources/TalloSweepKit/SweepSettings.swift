import Foundation

/// What you can change in the app. Every field has a default and decodes leniently, so adding one later never
/// loses what is already saved.
public struct SweepSettings: Equatable, Codable, Sendable {
  /// The tallo checkout. `~` is expanded.
  public var repoPath = "~/dev/tallo"
  /// The Node to run the sweep with; empty finds one (Homebrew, then the PATH).
  public var nodePath = ""
  /// A board on a light lane (a few requests each: Greenhouse, Lever, Ashby...) is refreshed once it is this many
  /// hours old. Boards completed more recently are skipped, so a restart resumes where the last pass stopped.
  public var staleHours = 24
  /// The same for heavy lanes (hundreds to thousands of requests a board: Workday, Oracle, big employers' own sites).
  public var heavyStaleHours = 24
  /// A pass starts once this many boards are due...
  public var batchBoards = 200
  /// ...or once a due board has waited this many hours.
  public var maxWaitHours = 12
  /// Lanes to run; empty runs them all.
  public var lanes: [String] = []
  /// Hold the Mac awake while the sweep runs and is not paused.
  public var keepAwake = true
  /// Start another pass after each one ends, until the owner presses Pause.
  public var keepRefreshing = true
  /// Minutes to wait after a pass ends before the next starts.
  public var cooldownMinutes = 30
  /// The owner pressed Pause. It outlasts a relaunch: only Resume lifts it.
  public var userPaused = false
  /// Failing boards per lane the owner has already seen. Only failures above this baseline are new.
  public var seenFailing: [String: Int] = [:]
  /// Saved settings format version, so a changed default can be migrated once without touching custom values.
  public var settingsVersion = SweepSettings.currentVersion
  public var rules = PauseRules()
  public var notifications = Notifications()

  /// The current settings format. Version 1 (unversioned) used a 48-hour heavy refresh and no seen baselines.
  public static let currentVersion = 2
  /// The runner's default `budget.maxRowsWritten`; shown and restored in Settings.
  public static let defaultRowBudget = 6_000_000

  /// How passes are grouped, for `RefreshPolicy`.
  public var batching: RefreshPolicy.Batching {
    RefreshPolicy.Batching(
      lanes: lanes.isEmpty ? nil : lanes, boards: batchBoards, maxWaitHours: maxWaitHours, staleHours: staleHours,
      heavyStaleHours: heavyStaleHours)
  }

  /// What the menu bar item shows.
  public var menuBar = MenuBarStyle.symbolAndAge

  public enum MenuBarStyle: String, Codable, Sendable {
    /// The state symbol and the share of boards updated in the last 24 hours (`92%`). The raw value predates it.
    case symbolAndAge
    /// The state symbol only.
    case symbol
  }

  public struct Notifications: Equatable, Codable, Sendable {
    public var finished = true
    public var problems = true
    public var budget = true
    /// 90% of boards have gone 10 days without a complete listing.
    public var stale = true
    public init() {}
    public init(from decoder: any Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      finished = try c.decodeIfPresent(Bool.self, forKey: .finished) ?? true
      problems = try c.decodeIfPresent(Bool.self, forKey: .problems) ?? true
      budget = try c.decodeIfPresent(Bool.self, forKey: .budget) ?? true
      stale = try c.decodeIfPresent(Bool.self, forKey: .stale) ?? true
    }
  }

  public init() {}

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let d = SweepSettings()
    let savedVersion = try c.decodeIfPresent(Int.self, forKey: .settingsVersion) ?? 1
    repoPath = try c.decodeIfPresent(String.self, forKey: .repoPath) ?? d.repoPath
    nodePath = try c.decodeIfPresent(String.self, forKey: .nodePath) ?? d.nodePath
    staleHours = try c.decodeIfPresent(Int.self, forKey: .staleHours) ?? d.staleHours
    heavyStaleHours = try c.decodeIfPresent(Int.self, forKey: .heavyStaleHours) ?? d.heavyStaleHours
    // Before the daily schedule (D24) the heavy default was 48; move that old default once, leave custom values.
    if savedVersion < Self.currentVersion, heavyStaleHours == 48 { heavyStaleHours = d.heavyStaleHours }
    batchBoards = try c.decodeIfPresent(Int.self, forKey: .batchBoards) ?? d.batchBoards
    maxWaitHours = try c.decodeIfPresent(Int.self, forKey: .maxWaitHours) ?? d.maxWaitHours
    lanes = try c.decodeIfPresent([String].self, forKey: .lanes) ?? d.lanes
    keepAwake = try c.decodeIfPresent(Bool.self, forKey: .keepAwake) ?? d.keepAwake
    keepRefreshing = try c.decodeIfPresent(Bool.self, forKey: .keepRefreshing) ?? d.keepRefreshing
    cooldownMinutes = try c.decodeIfPresent(Int.self, forKey: .cooldownMinutes) ?? d.cooldownMinutes
    userPaused = try c.decodeIfPresent(Bool.self, forKey: .userPaused) ?? d.userPaused
    seenFailing = try c.decodeIfPresent([String: Int].self, forKey: .seenFailing) ?? d.seenFailing
    settingsVersion = Self.currentVersion
    rules = try c.decodeIfPresent(PauseRules.self, forKey: .rules) ?? d.rules
    notifications = try c.decodeIfPresent(Notifications.self, forKey: .notifications) ?? d.notifications
    // A style written by a newer build is not a failure: show the default until this build knows it.
    menuBar = (try? c.decodeIfPresent(MenuBarStyle.self, forKey: .menuBar)) ?? d.menuBar
  }
}

extension PauseRules {
  enum CodingKeys: String, CodingKey {
    case pauseOnSleep, pauseWhenOffline, pauseOnLowBattery, batteryFloorPercent, pauseWhenHot, pauseInLowPowerMode
    case settleAfterWake
  }

  public init(from decoder: any Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let d = PauseRules()
    pauseOnSleep = try c.decodeIfPresent(Bool.self, forKey: .pauseOnSleep) ?? d.pauseOnSleep
    pauseWhenOffline = try c.decodeIfPresent(Bool.self, forKey: .pauseWhenOffline) ?? d.pauseWhenOffline
    pauseOnLowBattery = try c.decodeIfPresent(Bool.self, forKey: .pauseOnLowBattery) ?? d.pauseOnLowBattery
    batteryFloorPercent = try c.decodeIfPresent(Int.self, forKey: .batteryFloorPercent) ?? d.batteryFloorPercent
    pauseWhenHot = try c.decodeIfPresent(Bool.self, forKey: .pauseWhenHot) ?? d.pauseWhenHot
    pauseInLowPowerMode = try c.decodeIfPresent(Bool.self, forKey: .pauseInLowPowerMode) ?? d.pauseInLowPowerMode
    settleAfterWake = try c.decodeIfPresent(TimeInterval.self, forKey: .settleAfterWake) ?? d.settleAfterWake
  }
}

/// Settings kept in `UserDefaults` as one JSON value.
public struct SettingsStore: Sendable {
  private let key = "tallo.sweep.settings.v1"
  nonisolated(unsafe) private let defaults: UserDefaults

  public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

  /// Missing settings are the defaults; saved settings that cannot be decoded throw instead of being reset.
  public func load() throws -> SweepSettings {
    guard let data = defaults.data(forKey: key) else { return SweepSettings() }
    return try JSONDecoder().decode(SweepSettings.self, from: data)
  }

  public func save(_ settings: SweepSettings) throws {
    let data = try JSONEncoder().encode(settings)
    defaults.set(data, forKey: key)
  }
}
