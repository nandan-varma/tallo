import AppKit
import SwiftUI
import TalloSweepKit

/// A native macOS Settings window whose height fits whichever tab is showing.
struct SettingsView: View {
  @Bindable var model: SweepModel
  @State private var tab: SettingsTab = .general
  @State private var heights: [SettingsTab: CGFloat] = [:]

  var body: some View {
    TabView(selection: $tab) {
      Tab("General", systemImage: "gearshape", value: SettingsTab.general) {
        GeneralSettings(model: model).measured(.general, into: $heights)
      }
      Tab("Schedule", systemImage: "clock.arrow.circlepath", value: SettingsTab.schedule) {
        ScheduleSettings(model: model).measured(.schedule, into: $heights)
      }
      Tab("Pausing", systemImage: "pause.circle", value: SettingsTab.pausing) {
        PausingSettings(model: model).measured(.pausing, into: $heights)
      }
      Tab("Runner", systemImage: "terminal", value: SettingsTab.runner) {
        RunnerSettings(model: model).measured(.runner, into: $heights)
      }
      Tab("Notifications", systemImage: "bell", value: SettingsTab.notifications) {
        NotificationSettings(model: model).measured(.notifications, into: $heights)
      }
      Tab("About", systemImage: "info.circle", value: SettingsTab.about) {
        AboutSettings(model: model).measured(.about, into: $heights)
      }
    }
    .frame(width: 520, height: heights[tab] ?? 420)
  }
}

private enum SettingsTab: Hashable {
  case general, schedule, pausing, runner, notifications, about
}

private extension View {
  /// Reports a tab's full form height so the window can fit the tab instead of showing a fixed tall box.
  func measured(_ tab: SettingsTab, into heights: Binding<[SettingsTab: CGFloat]>) -> some View {
    fixedSize(horizontal: false, vertical: true)
      .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height in
        let height = ceil(height)
        if heights.wrappedValue[tab] != height { heights.wrappedValue[tab] = height }
      }
  }
}

/// A form row label with a quiet default note, shown only when the value differs from `SweepSettings()`.
private struct SettingTitle: View {
  let title: String
  var subtitle: String?
  let isDefault: Bool
  let defaultText: String

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(title)
      if let subtitle {
        Text(subtitle).font(.caption).foregroundStyle(.secondary)
      }
      if !isDefault {
        Text("Default \(defaultText)").font(.caption).foregroundStyle(.secondary)
      }
    }
  }
}

/// Restores one tab's fields to `SweepSettings()` defaults, at the bottom right of the tab.
private struct RestoreDefaultsRow: View {
  let canRestore: Bool
  let help: String
  let action: () -> Void

  var body: some View {
    HStack {
      Spacer()
      Button("Restore Defaults", action: action)
        .disabled(!canRestore)
        .help(help)
    }
  }
}

// MARK: - General

private struct GeneralSettings: View {
  @Bindable var model: SweepModel
  @State private var launchAtLogin = LoginItem.isEnabled
  private let defaults = SweepSettings()

  var body: some View {
    Form {
      Section {
        Toggle("Open at login", isOn: $launchAtLogin)
          .onChange(of: launchAtLogin) { _, enabled in
            guard enabled != LoginItem.isEnabled else { return }
            model.setLaunchAtLogin(enabled)
            launchAtLogin = LoginItem.isEnabled
          }
        if let error = model.loginItemError {
          Label(error, systemImage: "exclamationmark.triangle.fill")
            .font(.caption).foregroundStyle(.orange)
        }
      } header: {
        Text("Startup")
      } footer: {
        Text("Opens Tallo Sweep when you log in to the Mac.")
      }

      Section {
        Picker(selection: $model.settings.menuBar) {
          Text("Symbol and catalogue age").tag(SweepSettings.MenuBarStyle.symbolAndAge)
          Text("Symbol only").tag(SweepSettings.MenuBarStyle.symbol)
        } label: {
          SettingTitle(
            title: "Menu bar shows", isDefault: model.settings.menuBar == defaults.menuBar,
            defaultText: "Symbol and catalogue age")
        }
        .help("Default: Symbol and catalogue age")
        HStack {
          Text("Preview").foregroundStyle(.secondary)
          Spacer()
          preview
        }
      } header: {
        Text("Menu bar")
      } footer: {
        Text("The symbol shows what the sweep is doing; the age shows how long ago 90% of boards were last completed.")
      }

      Section {
        Toggle(isOn: $model.settings.keepAwake) {
          SettingTitle(
            title: "Keep the Mac awake while collecting", isDefault: model.settings.keepAwake == defaults.keepAwake,
            defaultText: "On")
        }
        .help("Default: On")
      } footer: {
        Text("Stops idle sleep while a pass runs. Pausing, stopping, or closing the lid on battery lets the Mac sleep.")
      }

      Section {
        RestoreDefaultsRow(
          canRestore: model.settings.menuBar != defaults.menuBar || model.settings.keepAwake != defaults.keepAwake,
          help: "Restore General settings to their defaults"
        ) {
          model.settings.menuBar = defaults.menuBar
          model.settings.keepAwake = defaults.keepAwake
        }
      }
    }
    .formStyle(.grouped)
    .onAppear { launchAtLogin = LoginItem.isEnabled }
  }

  private var preview: some View {
    let age = model.freshness?.p90Age(now: model.minute)
    return HStack(spacing: 4) {
      Image(systemName: model.phase.symbol).symbolRenderingMode(.hierarchical)
      if model.settings.menuBar == .symbolAndAge {
        Text(age.map { Format.shortAge($0) } ?? "–").monospacedDigit()
      }
    }
    .padding(.horizontal, 10).padding(.vertical, 4)
    .background(.quaternary, in: .capsule)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Menu bar preview")
    .accessibilityValue(previewDescription(age: age))
  }

  private func previewDescription(age: TimeInterval?) -> String {
    let parts = [model.phase.title, age.map { "catalogue \(Format.age($0)) old" }].compactMap { $0 }
    return parts.joined(separator: ", ")
  }
}

// MARK: - Schedule

private struct ScheduleSettings: View {
  @Bindable var model: SweepModel
  private let defaults = SweepSettings()

  var body: some View {
    let budgetRows = budget.wrappedValue
    let defaultBudget = SweepSettings.defaultRowBudget
    Form {
      Section {
        Toggle(isOn: $model.settings.keepRefreshing) {
          SettingTitle(
            title: "Keep refreshing", isDefault: model.settings.keepRefreshing == defaults.keepRefreshing,
            defaultText: "On")
        }
        .help("Default: On")
        Stepper(value: $model.settings.cooldownMinutes, in: 5...240, step: 5) {
          LabeledContent {
            Text(Format.minutes(model.settings.cooldownMinutes))
          } label: {
            SettingTitle(
              title: "Rest between passes", isDefault: model.settings.cooldownMinutes == defaults.cooldownMinutes,
              defaultText: Format.minutes(defaults.cooldownMinutes))
          }
        }
        .help("Default: \(Format.minutes(defaults.cooldownMinutes))")
        .disabled(!model.settings.keepRefreshing)
      } header: {
        Text("Passes")
      } footer: {
        Text("Passes start by themselves when the batch below is due, never sooner than the rest after the last one. Off: passes run only when you press Start.")
      }

      Section {
        Stepper(value: $model.settings.staleHours, in: 6...168, step: 6) {
          LabeledContent {
            Text("every \(Format.hours(model.settings.staleHours))")
          } label: {
            SettingTitle(
              title: "Light boards", isDefault: model.settings.staleHours == defaults.staleHours,
              defaultText: "every \(Format.hours(defaults.staleHours))")
          }
        }
        .help("Default: every \(Format.hours(defaults.staleHours))")
        Stepper(value: $model.settings.heavyStaleHours, in: 12...168, step: 12) {
          LabeledContent {
            Text("every \(Format.hours(model.settings.heavyStaleHours))")
          } label: {
            SettingTitle(
              title: "Heavy boards", isDefault: model.settings.heavyStaleHours == defaults.heavyStaleHours,
              defaultText: "every \(Format.hours(defaults.heavyStaleHours))")
          }
        }
        .help("Default: every \(Format.hours(defaults.heavyStaleHours))")
      } header: {
        Text("Refresh each board")
      } footer: {
        Text("The server decides when a board is due; every board is due daily. A board is never collected sooner than this. Heavy boards cost hundreds to thousands of requests (Workday, Oracle, iCIMS, big employers' own sites), so they can be made to wait longer than light ones.")
      }

      Section {
        Stepper(value: $model.settings.batchBoards, in: 25...2000, step: 25) {
          LabeledContent {
            Text("\(model.settings.batchBoards) boards are due")
          } label: {
            SettingTitle(
              title: "Start when", isDefault: model.settings.batchBoards == defaults.batchBoards,
              defaultText: "\(defaults.batchBoards) boards")
          }
        }
        .help("Default: \(defaults.batchBoards) boards are due")
        Stepper(value: $model.settings.maxWaitHours, in: 1...48) {
          LabeledContent {
            Text(Format.hours(model.settings.maxWaitHours))
          } label: {
            SettingTitle(
              title: "…or when a due board has waited", isDefault: model.settings.maxWaitHours == defaults.maxWaitHours,
              defaultText: Format.hours(defaults.maxWaitHours))
          }
        }
        .help("Default: \(Format.hours(defaults.maxWaitHours))")
      } header: {
        Text("Batch passes")
      } footer: {
        Text("Passes wait until enough boards are due, so the sweep is not started for a handful. A board that failed is retried after 1, 3 and 6 hours, then once a day.")
      }

      Section {
        Stepper(value: budget, in: 500_000...50_000_000, step: 500_000) {
          LabeledContent {
            Text(Format.count(budgetRows))
          } label: {
            SettingTitle(
              title: "Row budget per pass", isDefault: budgetRows == defaultBudget,
              defaultText: "\(Format.count(defaultBudget)) rows")
          }
        }
        .help("Default: \(Format.count(defaultBudget)) rows")
      } header: {
        Text("Row budget")
      } footer: {
        Text("The most rows a pass may write to D1; when it reaches this, every lane holds until you raise it.")
      }

      Section {
        RestoreDefaultsRow(canRestore: canRestore(budgetRows: budgetRows), help: "Restore Schedule settings to their defaults") {
          model.settings.keepRefreshing = defaults.keepRefreshing
          model.settings.cooldownMinutes = defaults.cooldownMinutes
          model.settings.staleHours = defaults.staleHours
          model.settings.heavyStaleHours = defaults.heavyStaleHours
          model.settings.batchBoards = defaults.batchBoards
          model.settings.maxWaitHours = defaults.maxWaitHours
          if budgetRows != SweepSettings.defaultRowBudget { model.setBudget(SweepSettings.defaultRowBudget) }
        }
      }
    }
    .formStyle(.grouped)
  }

  private func canRestore(budgetRows: Int) -> Bool {
    model.settings.keepRefreshing != defaults.keepRefreshing
      || model.settings.cooldownMinutes != defaults.cooldownMinutes
      || model.settings.staleHours != defaults.staleHours
      || model.settings.heavyStaleHours != defaults.heavyStaleHours
      || model.settings.batchBoards != defaults.batchBoards
      || model.settings.maxWaitHours != defaults.maxWaitHours
      || budgetRows != SweepSettings.defaultRowBudget
  }

  private var budget: Binding<Int> {
    Binding(
      get: { min(max(model.budget ?? SweepSettings.defaultRowBudget, 500_000), 50_000_000) },
      set: { model.setBudget($0) })
  }
}

// MARK: - Pausing

private struct PausingSettings: View {
  @Bindable var model: SweepModel
  private let defaults = SweepSettings()

  var body: some View {
    let rules = defaults.rules
    Form {
      Section {
        Toggle(isOn: $model.settings.rules.pauseOnSleep) {
          SettingTitle(
            title: "Pause when the Mac sleeps", isDefault: model.settings.rules.pauseOnSleep == rules.pauseOnSleep,
            defaultText: "On")
        }
        .help("Default: On")
        Stepper(value: settle, in: 0...60, step: 5) {
          SettingTitle(
            title: settleText, isDefault: model.settings.rules.settleAfterWake == rules.settleAfterWake,
            defaultText: "\(Int(rules.settleAfterWake)) seconds")
        }
        .help("Default: \(Int(rules.settleAfterWake)) seconds")
        .disabled(!model.settings.rules.pauseOnSleep)
        Toggle(isOn: $model.settings.rules.pauseWhenOffline) {
          SettingTitle(
            title: "Pause when offline", isDefault: model.settings.rules.pauseWhenOffline == rules.pauseWhenOffline,
            defaultText: "On")
        }
        .help("Default: On")
        Toggle(isOn: $model.settings.rules.pauseWhenHot) {
          SettingTitle(
            title: "Pause when the Mac gets hot", isDefault: model.settings.rules.pauseWhenHot == rules.pauseWhenHot,
            defaultText: "On")
        }
        .help("Default: On")
        Toggle(isOn: $model.settings.rules.pauseInLowPowerMode) {
          SettingTitle(
            title: "Pause in Low Power Mode",
            isDefault: model.settings.rules.pauseInLowPowerMode == rules.pauseInLowPowerMode, defaultText: "On")
        }
        .help("Default: On")
      } footer: {
        Text("Sleep covers the lid, the Apple menu and idle sleep; display sleep and screen lock do not pause. Your Pause button always wins.")
      }

      Section {
        Toggle(isOn: $model.settings.rules.pauseOnLowBattery) {
          SettingTitle(
            title: "Pause on low battery", isDefault: model.settings.rules.pauseOnLowBattery == rules.pauseOnLowBattery,
            defaultText: "Off")
        }
        .help("Default: Off")
        Stepper(value: $model.settings.rules.batteryFloorPercent, in: 5...80, step: 5) {
          SettingTitle(
            title: "Pause below \(model.settings.rules.batteryFloorPercent)% battery",
            isDefault: model.settings.rules.batteryFloorPercent == rules.batteryFloorPercent,
            defaultText: "\(rules.batteryFloorPercent)%")
        }
        .help("Default: \(rules.batteryFloorPercent)%")
        .disabled(!model.settings.rules.pauseOnLowBattery)
      } footer: {
        Text("Pauses on battery below this level and resumes on power or five points higher.")
      }

      Section {
        RestoreDefaultsRow(
          canRestore: model.settings.rules != rules,
          help: "Restore Pausing settings to their defaults. Your Pause button is kept."
        ) {
          model.settings.rules = rules
        }
      }
    }
    .formStyle(.grouped)
  }

  private var settle: Binding<Int> {
    Binding(
      get: { Int(model.settings.rules.settleAfterWake) },
      set: { model.settings.rules.settleAfterWake = TimeInterval($0) })
  }

  private var settleText: String {
    let seconds = Int(model.settings.rules.settleAfterWake)
    return seconds == 0 ? "Resume immediately after waking" : "Wait \(seconds) seconds after waking"
  }
}

// MARK: - Runner

private struct RunnerSettings: View {
  @Bindable var model: SweepModel
  @State private var problems: [SetupProblem] = []
  private let defaults = SweepSettings()

  var body: some View {
    Form {
      Section {
        LabeledContent("Tallo folder") {
          Text(abbreviateHome(model.settings.repoPath))
            .lineLimit(1).truncationMode(.middle)
            .textSelection(.enabled)
        }
        HStack(spacing: 8) {
          Button("Choose…") { chooseRepo() }
            .accessibilityLabel("Choose Tallo folder")
          if let suggested = model.suggestedRepo {
            Button("Use \(suggested)") { model.useRepo(suggested) }
              .accessibilityLabel("Use the Tallo folder at \(suggested)")
          }
          Spacer()
        }
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 8) {
            TextField("Node", text: $model.settings.nodePath, prompt: Text("Found automatically"))
              .accessibilityLabel("Node path")
            Button("Choose…") { chooseNode() }
              .accessibilityLabel("Choose Node executable")
          }
          if model.settings.nodePath != defaults.nodePath {
            Text("Default automatic").font(.caption).foregroundStyle(.secondary)
          }
        }
        .help("Default: Found automatically")
      } header: {
        Text("Runner")
      } footer: {
        Text("The tallo checkout and the Node binary the sweep runs with; leave Node empty to find it automatically.")
      }

      Section {
        if problems.isEmpty {
          Label("Ready to run", systemImage: "checkmark.circle.fill")
            .foregroundStyle(.green)
        } else {
          ForEach(problems) { problem in
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .accessibilityHidden(true)
              VStack(alignment: .leading, spacing: 2) {
                Text(problem.message)
                Text(problem.fix).font(.caption).foregroundStyle(.secondary)
              }
            }
            .accessibilityElement(children: .combine)
          }
        }
      } header: {
        Text("Setup")
      } footer: {
        Text("Checked when you change the folder or Node; a pass can start when this is green.")
      }

      Section {
        lanes
      } header: {
        Text("Lanes")
      } footer: {
        Text("All lanes runs every lane, including ones added later. Turn it off to choose lanes by hand.")
      }

      Section {
        laneTuning
      } header: {
        Text("Lane tuning")
      } footer: {
        Text("Tuning set by hand in control.json. Reset removes it from the file; the runner keeps the current value until the next pass, which then starts from what it has learned.")
      }

      Section {
        Button("Show sweep files in Finder") { model.openLogs() }
      } footer: {
        Text("Opens the folder holding status.json, the logs and the boards list.")
      }

      Section {
        RestoreDefaultsRow(
          canRestore: model.settings.nodePath != defaults.nodePath || model.settings.lanes != defaults.lanes,
          help: "Restore Node and lanes to their defaults. The tallo folder stays."
        ) {
          model.settings.nodePath = defaults.nodePath
          model.settings.lanes = defaults.lanes
        }
      }
    }
    .formStyle(.grouped)
    .onAppear { refresh() }
    .onChange(of: model.settings.repoPath) { _, _ in
      model.clearSetupProblem()
      refresh()
    }
    .onChange(of: model.settings.nodePath) { _, _ in
      model.clearSetupProblem()
      refresh()
    }
  }

  private var tunedLanes: [String] {
    SweepStatus.Lane.sortedNames(model.laneControls.filter { $0.value.hasTuning }.map(\.key))
  }

  @ViewBuilder private var laneTuning: some View {
    let names = tunedLanes
    if names.isEmpty {
      Text("No lane overrides").foregroundStyle(.secondary)
    } else {
      ForEach(names, id: \.self) { name in
        if let control = model.laneControls[name] {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
              Text(laneTitle(name)).font(.callout.weight(.medium))
              Text(tuningPhrases(control).joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            Button("Reset") { model.resetLaneTuning(name) }
              .accessibilityValue("\(laneTitle(name)) tuning")
              .help("Reset \(laneTitle(name)) tuning")
          }
        }
      }
    }
    HStack {
      Spacer()
      Button("Reset All") { model.resetAllLaneTuning() }
        .disabled(names.isEmpty)
        .help("Remove every lane tuning override from control.json")
    }
  }

  private func tuningPhrases(_ control: ControlFile.LaneControl) -> [String] {
    var parts: [String] = []
    if let n = control.perHost {
      parts.append("\(n) \(n == 1 ? "board" : "boards") per host")
    }
    if let n = control.perHostCeiling {
      parts.append("up to \(n) \(n == 1 ? "board" : "boards") per host")
    }
    if let n = control.gapMs {
      parts.append("\(n) ms between requests")
    }
    if let n = control.concurrency {
      parts.append("\(n) \(n == 1 ? "board" : "boards") at once")
    }
    if let ceiling = control.ceiling {
      if let concurrency = control.concurrency {
        if concurrency != ceiling { parts.append("up to \(ceiling) at once") }
      } else {
        parts.append("up to \(ceiling) \(ceiling == 1 ? "board" : "boards") at once")
      }
    }
    return parts
  }

  @ViewBuilder private var lanes: some View {
    let known = knownLanes
    if known.isEmpty {
      TextField("Lanes", text: lanesText, prompt: Text("All"))
        .accessibilityLabel("Lanes, separated by spaces")
        .help("Default: All lanes")
    } else {
      Toggle(isOn: allLanes) {
        SettingTitle(
          title: "All lanes",
          subtitle: model.settings.lanes.isEmpty ? "Running every lane" : "Running only the lanes below",
          isDefault: model.settings.lanes == defaults.lanes, defaultText: "All lanes")
      }
      .help("Default: All lanes")
      .accessibilityValue(
        model.settings.lanes.isEmpty
          ? "On, running every lane" : "Off, running \(model.settings.lanes.count) of \(known.count) lanes")
      ForEach(known, id: \.self) { name in
        Toggle(laneTitle(name), isOn: laneBinding(name, known: known))
          .disabled(model.settings.lanes.isEmpty)
      }
    }
  }

  private var knownLanes: [String] {
    var names = Set(model.status?.lanes.map(\.name) ?? [])
    if let keys = model.freshness?.lanes.keys { names.formUnion(keys) }
    return SweepStatus.Lane.sortedNames(Array(names))
  }

  /// Empty lanes means all of them, so this switch mirrors that state directly.
  private var allLanes: Binding<Bool> {
    Binding(
      get: { model.settings.lanes.isEmpty },
      set: { on in model.settings.lanes = on ? [] : knownLanes })
  }

  private func laneBinding(_ name: String, known: [String]) -> Binding<Bool> {
    Binding(
      get: { model.settings.lanes.isEmpty || model.settings.lanes.contains(name) },
      set: { on in
        var picked = model.settings.lanes.isEmpty ? known : model.settings.lanes
        if on {
          if !picked.contains(name) { picked.append(name) }
        } else {
          picked.removeAll { $0 == name }
        }
        model.settings.lanes = picked
      })
  }

  private var lanesText: Binding<String> {
    Binding(
      get: { model.settings.lanes.joined(separator: " ") },
      set: { model.settings.lanes = $0.split(whereSeparator: \.isWhitespace).map(String.init) })
  }

  private func refresh() { problems = model.setupProblems() }

  private func abbreviateHome(_ path: String) -> String {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    if path == home { return "~" }
    if path.hasPrefix(home + "/") { return "~" + String(path.dropFirst(home.count)) }
    return path
  }

  private func chooseRepo() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "Choose"
    panel.message = "Choose the tallo checkout folder."
    let expanded = NSString(string: model.settings.repoPath).expandingTildeInPath
    if FileManager.default.fileExists(atPath: expanded) {
      panel.directoryURL = URL(fileURLWithPath: expanded, isDirectory: true)
    }
    guard panel.runModal() == .OK, let url = panel.url else { return }
    model.settings.repoPath = abbreviateHome(url.path)
  }

  private func chooseNode() {
    let panel = NSOpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.prompt = "Choose"
    panel.message = "Choose the node executable."
    let current = model.settings.nodePath
    let expanded = NSString(string: current).expandingTildeInPath
    if !current.isEmpty, FileManager.default.fileExists(atPath: expanded) {
      panel.directoryURL = URL(fileURLWithPath: expanded).deletingLastPathComponent()
    }
    guard panel.runModal() == .OK, let url = panel.url else { return }
    model.settings.nodePath = abbreviateHome(url.path)
  }
}

// MARK: - Notifications

private struct NotificationSettings: View {
  @Bindable var model: SweepModel
  private let defaults = SweepSettings.Notifications()

  var body: some View {
    let notifications = model.settings.notifications
    Form {
      if model.notificationsAllowed == false {
        Section {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
              .foregroundStyle(.orange)
              .accessibilityHidden(true)
            Text("Notifications are turned off for Tallo Sweep.")
            Spacer()
            Button("Open System Settings") { model.openNotificationSettings() }
              .accessibilityLabel("Open System Settings")
              .accessibilityHint("Opens notification settings in System Settings")
          }
        } footer: {
          Text("Allow Tallo Sweep in System Settings to receive these alerts.")
        }
      }

      Section {
        Toggle(isOn: $model.settings.notifications.finished) {
          SettingTitle(
            title: "A pass finishes",
            subtitle: "Only matters when Keep refreshing is off; otherwise passes finish all day.",
            isDefault: notifications.finished == defaults.finished, defaultText: "On")
        }
        .help("Default: On")
        Toggle(isOn: $model.settings.notifications.stale) {
          SettingTitle(
            title: "A board is 10 days old", isDefault: notifications.stale == defaults.stale, defaultText: "On")
        }
        .help("Default: On")
        Toggle(isOn: $model.settings.notifications.problems) {
          SettingTitle(
            title: "Something goes wrong", isDefault: notifications.problems == defaults.problems,
            defaultText: "On")
        }
        .help("Default: On")
        Toggle(isOn: $model.settings.notifications.budget) {
          SettingTitle(
            title: "The budget passes 80%", isDefault: notifications.budget == defaults.budget, defaultText: "On")
        }
        .help("Default: On")
      } header: {
        Text("Notify me when")
      } footer: {
        Text("Alerts appear in Notification Center while Tallo Sweep runs in the background.")
      }

      Section {
        RestoreDefaultsRow(
          canRestore: model.settings.notifications != defaults,
          help: "Restore Notifications settings to their defaults"
        ) {
          model.settings.notifications = defaults
        }
      }
    }
    .formStyle(.grouped)
    .task { await model.refreshNotificationStatus() }
  }
}

// MARK: - About

private struct AboutSettings: View {
  @Bindable var model: SweepModel
  @State private var copied = false

  var body: some View {
    Form {
      Section {
        VStack(alignment: .leading, spacing: 6) {
          Text("Tallo Sweep").font(.title2.weight(.semibold))
          Text("Version \(version)").font(.callout).foregroundStyle(.secondary).monospacedDigit()
          Text("Tallo Sweep keeps the Tallo job catalogue up to date. It runs the sweep in the background pass after pass, shows the catalogue's age in the menu bar, and pauses itself when the Mac sleeps, goes offline or runs hot. Press Pause any time; it stays paused until you press Resume.")
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 4)
      } footer: {
        Text("A small menu-bar helper that keeps jobs fresh and links straight to employers.")
      }

      Section {
        LabeledContent("Sweep folder") {
          Text(model.paths.directory.path)
            .lineLimit(1).truncationMode(.middle)
            .textSelection(.enabled)
        }
        HStack(spacing: 8) {
          Button(copied ? "Copied" : "Copy diagnostics") { copyDiagnostics() }
            .accessibilityLabel(copied ? "Copied" : "Copy diagnostics")
          if copied {
            Label("Copied to clipboard", systemImage: "checkmark")
              .font(.caption).foregroundStyle(.secondary)
          }
          Spacer()
        }
      } footer: {
        Text("Diagnostics hold the app and macOS version, the sweep state, the settings, per-lane failing counts, seen baselines and lane overrides, and the folder path. No tokens.")
      }
    }
    .formStyle(.grouped)
  }

  private var version: String {
    let info = Bundle.main.infoDictionary
    let short = info?["CFBundleShortVersionString"] as? String ?? "1.0.0"
    let build = info?["CFBundleVersion"] as? String ?? "1"
    return "\(short) (\(build))"
  }

  private func copyDiagnostics() {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let settings: String
    do {
      settings = String(decoding: try encoder.encode(model.settings), as: UTF8.self)
    } catch {
      settings = "Could not encode settings: \(error.localizedDescription)"
      SweepLog.model.error("Could not encode diagnostics settings: \(error.localizedDescription, privacy: .public)")
    }
    let text = """
    Tallo Sweep \(version)
    macOS \(ProcessInfo.processInfo.operatingSystemVersionString)
    Sweep state: \(model.phase.title)
    Sweep folder: \(model.paths.directory.path)
    Settings:
    \(settings)
    Lane failing counts: \(failingCounts())
    Seen failing baselines: \(seenBaselines())
    Lane overrides:
    \(laneOverrides())
    """
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
    copied = true
    Task {
      try? await Task.sleep(for: .seconds(2))  // cancelled when the window closes
      copied = false
    }
  }

  private func failingCounts() -> String {
    guard let lanes = model.freshness?.lanes, !lanes.isEmpty else { return "none" }
    let names = SweepStatus.Lane.sortedNames(Array(lanes.keys))
    return names.map { "\($0)=\(lanes[$0]?.failing ?? 0)" }.joined(separator: ", ")
  }

  private func seenBaselines() -> String {
    let seen = model.settings.seenFailing
    guard !seen.isEmpty else { return "none" }
    let names = SweepStatus.Lane.sortedNames(Array(seen.keys))
    return names.map { "\($0)=\(seen[$0] ?? 0)" }.joined(separator: ", ")
  }

  private func laneOverrides() -> String {
    let names = SweepStatus.Lane.sortedNames(Array(model.laneControls.keys))
    let lines = names.compactMap { name -> String? in
      guard let control = model.laneControls[name] else { return nil }
      var parts: [String] = []
      if let value = control.enabled { parts.append("enabled=\(value)") }
      if let value = control.paused { parts.append("paused=\(value)") }
      if let value = control.concurrency { parts.append("concurrency=\(value)") }
      if let value = control.ceiling { parts.append("ceiling=\(value)") }
      if let value = control.perHost { parts.append("perHost=\(value)") }
      if let value = control.perHostCeiling { parts.append("perHostCeiling=\(value)") }
      if let value = control.gapMs { parts.append("gapMs=\(value)") }
      guard !parts.isEmpty else { return nil }
      return "  \(name): \(parts.joined(separator: ", "))"
    }
    return lines.isEmpty ? "  none" : lines.joined(separator: "\n")
  }
}
