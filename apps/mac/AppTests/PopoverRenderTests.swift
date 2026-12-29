import AppKit
import Foundation
import SwiftUI
import TalloSweepKit
import Testing

@testable import TalloSweep

/// Renders the popover offscreen in light and dark mode for the main states, so the layout can be checked from PNGs.
/// Output: `temporaryDirectory/tallo-ui`, or `TALLO_UI_RENDER_DIR` when that environment variable is set.
@MainActor
struct PopoverRenderTests {
  private static var outputDirectory: URL {
    if let override = ProcessInfo.processInfo.environment["TALLO_UI_RENDER_DIR"], !override.isEmpty {
      return URL(fileURLWithPath: override, isDirectory: true)
    }
    return FileManager.default.temporaryDirectory.appending(path: "tallo-ui", directoryHint: .isDirectory)
  }

  private struct Rig {
    let model: SweepModel
    let paths: SweepPaths
    let directory: URL
    let defaults: UserDefaults
    let suiteName: String

    func cleanup() {
      try? FileManager.default.removeItem(at: directory)
      defaults.removePersistentDomain(forName: suiteName)
    }
  }

  private func rig(configure: (inout SweepSettings) -> Void = { _ in }) throws -> Rig {
    let directory = FileManager.default.temporaryDirectory.appending(
      path: "tallo-render-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let paths = SweepPaths(directory: directory)
    let suiteName = "tallo-render-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    var settings = SweepSettings()
    settings.keepAwake = false
    configure(&settings)
    let store = SettingsStore(defaults: defaults)
    try store.save(settings)
    return Rig(
      model: SweepModel(paths: paths, store: store), paths: paths, directory: directory, defaults: defaults,
      suiteName: suiteName)
  }

  private func iso(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  private func writeJSON(_ object: Any, to url: URL) throws {
    let data = try JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])
    try data.write(to: url)
  }

  private func buckets(
    lt1d: Int = 0, d1to3: Int = 0, d3to7: Int = 0, d7to10: Int = 0, d10to14: Int = 0, d14plus: Int = 0, never: Int = 0
  ) -> [String: Any] {
    ["lt1d": lt1d, "d1to3": d1to3, "d3to7": d3to7, "d7to10": d7to10, "d10to14": d10to14, "d14plus": d14plus, "never": never]
  }

  private func laneFreshness(_ total: Int, oldest: Date?, _ buckets: [String: Any]) -> [String: Any] {
    ["total": total, "oldestCompletedAt": oldest.map(iso) ?? NSNull(), "buckets": buckets]
  }

  private func writeFreshness(_ rig: Rig, now: Date, oldestHours: Double) throws {
    let calendars = Calendar.current
    let oldest = calendars.date(byAdding: .second, value: -Int(oldestHours * 3600), to: now)!
    let median = calendars.date(byAdding: .minute, value: -18 * 60, to: now)!
    let lanes: [String: Any] = [
      "greenhouse": laneFreshness(
        4095, oldest: now.addingTimeInterval(-2 * 3600 - 100),
        buckets(lt1d: 3960, d1to3: 120, d3to7: 0, d7to10: 10, d10to14: 5, d14plus: 0, never: 0)),
      "lever": laneFreshness(
        1741, oldest: now.addingTimeInterval(-70 * 60),
        buckets(lt1d: 1640, d1to3: 90, d3to7: 0, d7to10: 11, d10to14: 0, d14plus: 0, never: 0)),
      "ashby": laneFreshness(
        2811, oldest: now.addingTimeInterval(-3 * 3600 - 10 * 60),
        buckets(lt1d: 2610, d1to3: 180, d3to7: 0, d7to10: 16, d10to14: 5, d14plus: 0, never: 0)),
      "smartrecruiters": laneFreshness(
        498, oldest: now.addingTimeInterval(-5 * 86_400 - 600),
        buckets(lt1d: 10, d1to3: 0, d3to7: 460, d7to10: 24, d10to14: 4, d14plus: 0, never: 0)),
      "workday": laneFreshness(
        549, oldest: now.addingTimeInterval(-4 * 86_400 - 3 * 3600),
        buckets(lt1d: 20, d1to3: 0, d3to7: 510, d7to10: 12, d10to14: 5, d14plus: 0, never: 2)),
      "oracle-icims": laneFreshness(
        107, oldest: now.addingTimeInterval(-11 * 86_400 - 3600),
        buckets(lt1d: 0, d1to3: 0, d3to7: 0, d7to10: 67, d10to14: 0, d14plus: 0, never: 40)),
      "small-ats": laneFreshness(
        1218, oldest: now.addingTimeInterval(-50 * 3600),
        buckets(lt1d: 1170, d1to3: 30, d3to7: 10, d7to10: 4, d10to14: 0, d14plus: 0, never: 4)),
      "big-sites": laneFreshness(
        5, oldest: now.addingTimeInterval(-9 * 86_400 - 3600),
        buckets(lt1d: 4, d1to3: 0, d3to7: 0, d7to10: 0, d10to14: 1, d14plus: 0, never: 0)),
    ]
    let object: [String: Any] = [
      "updatedAt": iso(now),
      "total": 11529,
      "oldestCompletedAt": iso(oldest),
      "medianCompletedAt": iso(median),
      "buckets": buckets(
        lt1d: 10780, d1to3: 420, d3to7: 120, d7to10: 130, d10to14: 42, d14plus: 6, never: 31),
      "dueNow": 1250,
      "staleHours": 24,
      "skipped": 2,
      "dead": 3,
      "unlaned": 21,
      "lanes": lanes,
    ]
    try writeJSON(object, to: rig.paths.freshness)
  }

  private func writeEvents(_ rig: Rig, now: Date) throws {
    let items: [(TimeInterval, String, String)] = [
      (390 * 60, "info", "pass finished: 248 boards in 1h 10m"),
      (360 * 60, "info", "next pass planned for 3:40 PM, when 240 boards are due"),
      (95 * 60, "info", "pass started: 2,760 boards due across 8 lanes"),
      (60 * 60, "info", "greenhouse: perHost 12 -> 14"),
      (48 * 60, "info", "ashby: perHost 8 -> 10"),
      (32 * 60, "warn", "workday: 2 boards timed out; backing off for 1h"),
      (18 * 60, "info", "lever: 100 boards done, 60 left"),
      (9 * 60, "info", "workday: concurrency 12 -> 14"),
      (4 * 60, "warn", "oracle-icims: rate limit on icims host, slowing down"),
    ]
    let lines = items.map { offset, level, message -> String in
      let object: [String: Any] = ["t": iso(now.addingTimeInterval(-offset)), "level": level, "message": message]
      let data = try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
      return String(decoding: data, as: UTF8.self)
    }
    try (lines.joined(separator: "\n") + "\n").write(to: rig.paths.events, atomically: true, encoding: .utf8)
  }

  private func writeStatus(_ rig: Rig, now: Date) throws {
    let boards: (String, Int, Int, Int, Int, Int, Int, Int, [String], [String], [String: Any]) -> [String: Any] = {
      state, due, done, pending, failed, stuck, requests, requestsPerMin, inFlight, errors, extra in
      var object: [String: Any] = [
        "state": state,
        "due": due,
        "done": done,
        "pending": pending,
        "failedPermanent": failed,
        "stuck": stuck,
        "deferred": 0,
        "inFlight": inFlight.map { idAndSeconds -> [String: Any] in
          let parts = idAndSeconds.split(separator: "@", maxSplits: 1)
          return ["id": String(parts[0]), "runningSec": Int(parts[1]) ?? 0]
        },
        "requests": requests,
        "r429": 0,
        "requestsPerMin": requestsPerMin,
        "boardsPerMin": 5.0,
        "etaMin": NSNull(),
        "errors": errors,
      ]
      for (key, value) in extra { object[key] = value }
      return object
    }
    let lanes: [String: Any] = [
      "greenhouse": boards(
        "running", 4083, 1280, 2798, 3, 0, 1110, 120,
        ["greenhouse:stripe@12", "greenhouse:figma@34"], [], ["etaMin": 35, "concurrency": 24, "ceiling": 24]),
      "workday": boards(
        "running", 549, 487, 20, 24, 7, 320, 48,
        [
          "workday:dollartree/dollartreeus@140", "workday:cvshealth/CVS_Health_Careers@72",
          "workday:lowes/Lowes@38",
        ],
        ["dollartree: timed out after 120s"], ["etaMin": 130, "concurrency": 12, "ceiling": 18, "r429": 2]),
      "lever": boards(
        "running", 400, 100, 120, 0, 0, 80, 30, ["lever:netflix@8"], [], ["etaMin": 60, "concurrency": 8, "ceiling": 12]),
      "ashby": boards(
        "running", 281, 60, 90, 1, 0, 60, 20, ["ashby:openai@15"], [], ["etaMin": 45, "concurrency": 6, "ceiling": 6]),
      "smartrecruiters": boards(
        "done", 90, 90, 0, 0, 0, 90, 0, [], [], ["etaMin": NSNull(), "concurrency": 8, "ceiling": 8]),
      "oracle-icims": boards(
        "done", 40, 39, 0, 1, 0, 40, 0, [], [], ["etaMin": NSNull(), "concurrency": 4, "ceiling": 4]),
      "small-ats": boards(
        "done", 120, 120, 0, 0, 0, 120, 0, [], [], ["etaMin": NSNull(), "concurrency": 16, "ceiling": 16]),
      "big-sites": boards(
        "done", 0, 0, 0, 0, 0, 0, 0, [], [], ["etaMin": NSNull(), "concurrency": 2, "ceiling": 2]),
      "microsoft": boards(
        "running", 1, 0, 0, 0, 0, 40, 2, ["microsoft:microsoft@745"], [], ["etaMin": NSNull(), "concurrency": 1, "ceiling": 1]),
    ]
    let object: [String: Any] = [
      "updatedAt": iso(now.addingTimeInterval(-1)),
      "startedAt": iso(now.addingTimeInterval(-1800)),
      "elapsedSec": 1800,
      "pid": Int(getpid()),
      "state": "running",
      "global": ["inFlight": 7, "maxInFlight": 42, "capacity": 42, "paused": false, "stop": false],
      "cost": [
        "rowsWritten": 5_446_708, "r2Puts": 12, "rowsPerMin": 14_680, "budget": 10_000_000, "budgetUsedPct": 54.5,
        "budgetHeld": false,
      ],
      "lanes": lanes,
    ]
    try writeJSON(object, to: rig.paths.status)
  }

  private func writePlan(_ rig: Rig, now: Date) throws {
    let due = [0, 0, 0, 0, 0, 0, 0, 240, 300]
    let waited = Array(repeating: 0, count: due.count)
    let object: [String: Any] = [
      "updatedAt": iso(now),
      "staleHours": 24,
      "heavyStaleHours": 24,
      "hours": 4,
      "lanes": [
        "greenhouse": ["heavy": false, "dueAt": due, "waitedAt": waited],
      ],
    ]
    try writeJSON(object, to: rig.paths.plan)
  }

  private func writeLastPass(_ rig: Rig, now: Date) throws {
    let object: [String: Any] = [
      "startedAt": iso(now.addingTimeInterval(-(3 * 3600 + 10 * 60))),
      "endedAt": iso(now.addingTimeInterval(-2 * 3600)),
      "reason": "finished",
      "due": 250,
      "done": 248,
      "failed": 2,
      "stuck": 0,
      "rowsWritten": 120_000,
    ]
    let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    try (String(decoding: data, as: UTF8.self) + "\n").write(to: rig.paths.passes, atomically: true, encoding: .utf8)
  }

  private func runningRig(now: Date) async throws -> Rig {
    let rig = try rig()
    try writeStatus(rig, now: now)
    try writeFreshness(rig, now: now, oldestHours: 3.2)
    try writeEvents(rig, now: now)
    try writeLastPass(rig, now: now)
    await rig.model.refresh()
    return rig
  }

  private func waitingRig(now: Date) async throws -> Rig {
    let rig = try rig()
    try writeFreshness(rig, now: now, oldestHours: 4.6)
    try writeEvents(rig, now: now)
    try writePlan(rig, now: now)
    try writeLastPass(rig, now: now)
    await rig.model.refresh()
    rig.model.scheduleStep(now: now)
    return rig
  }

  private func pausedRig(now: Date) async throws -> Rig {
    let rig = try await runningRig(now: now)
    rig.model.pauseByUser()
    return rig
  }

  private func problemRig(now: Date) async throws -> Rig {
    let rig = try rig { $0.repoPath = "/nonexistent/tallo" }
    try writeFreshness(rig, now: now, oldestHours: 4.6)
    try writeEvents(rig, now: now)
    try writeLastPass(rig, now: now)
    await rig.model.refresh()
    rig.model.start()
    return rig
  }

  private func render(_ model: SweepModel, page: PopoverView.Page = .home, name: String) throws {
    try render(PopoverView(model: model, initialPage: page), name: name)
  }

  private func render(_ content: some View, name: String) throws {
    try FileManager.default.createDirectory(at: Self.outputDirectory, withIntermediateDirectories: true)
    for (scheme, label) in [(ColorScheme.light, "light"), (ColorScheme.dark, "dark")] {
      let view = content
        .background(
          scheme == .dark
            ? Color(red: 0.12, green: 0.12, blue: 0.13)
            : Color(red: 0.96, green: 0.96, blue: 0.97)
        )
        .environment(\.colorScheme, scheme)
        // ImageRenderer drops Liquid Glass views on macOS 27; draw the same layout with flat material surfaces.
        .environment(\.flatGlassRendering, true)
      let renderer = ImageRenderer(content: view)
      renderer.scale = 2
      renderer.isOpaque = false
      renderer.proposedSize = ProposedViewSize(width: 340, height: nil)
      let image = try #require(renderer.nsImage)
      let tiff = try #require(image.tiffRepresentation)
      let bitmap = try #require(NSBitmapImageRep(data: tiff))
      let png = try #require(bitmap.representation(using: .png, properties: [:]))
      let url = Self.outputDirectory.appending(path: "\(name)-\(label).png")
      try png.write(to: url)
      #expect(png.count > 5_000)
      #expect(image.size.width > 300)
    }
  }

  @Test func rendersThePopoverStates() async throws {
    var rigs: [Rig] = []
    defer { rigs.forEach { $0.cleanup() } }

    let now = Date()
    let running = try await runningRig(now: now)
    rigs.append(running)
    try render(running.model, name: "running")
    try render(running.model, page: .lane("workday"), name: "lane-detail")
    try render(running.model, page: .activity, name: "activity")
    UserDefaults.standard.set(true, forKey: "lanes.restExpanded")
    defer { UserDefaults.standard.removeObject(forKey: "lanes.restExpanded") }
    // The expanded list outgrows the popover, which then scrolls, and ImageRenderer cannot draw a ScrollView.
    try render(LaneList(model: running.model, openLane: { _ in }).padding(16).frame(width: 340), name: "lanes-expanded")
    UserDefaults.standard.removeObject(forKey: "lanes.restExpanded")

    let waiting = try await waitingRig(now: now)
    rigs.append(waiting)
    try render(waiting.model, name: "waiting")

    let paused = try await pausedRig(now: now)
    rigs.append(paused)
    try render(paused.model, name: "paused")

    let problem = try await problemRig(now: now)
    rigs.append(problem)
    try render(problem.model, name: "problem")

    let files = try FileManager.default.contentsOfDirectory(atPath: Self.outputDirectory.path)
    for name in ["running", "lanes-expanded", "waiting", "paused", "problem", "lane-detail", "activity"] {
      for scheme in ["light", "dark"] {
        #expect(files.contains("\(name)-\(scheme).png"))
      }
    }
  }
}
