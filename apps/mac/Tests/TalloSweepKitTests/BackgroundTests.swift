import Foundation
import Testing

@testable import TalloSweepKit

/// How the app behaves while it sits in the background: how often it wakes, and what pauses it.
struct BackgroundTests {
  @Test func readsQuicklyOnlyWhileSomeoneLooksOrAPassRuns() {
    #expect(PollCadence.interval(visible: true, active: true, asleep: false) == 2)
    #expect(PollCadence.interval(visible: true, active: false, asleep: false) == 5)
    #expect(PollCadence.interval(visible: false, active: true, asleep: false) == 5)
    #expect(PollCadence.interval(visible: false, active: false, asleep: false) == 60)
  }

  @Test func stopsReadingWhileTheMacSleeps() {
    #expect(PollCadence.interval(visible: true, active: true, asleep: true) == nil)
  }

  @Test func wakesInTimeForTheNextPass() {
    #expect(PollCadence.interval(visible: false, active: false, asleep: false, nextEvent: 12) == 12)
    #expect(PollCadence.interval(visible: false, active: false, asleep: false, nextEvent: 600) == 60)
    #expect(PollCadence.interval(visible: false, active: false, asleep: false, nextEvent: -5) == 1)
  }

  @Test func lowPowerModePausesUnlessTheRuleIsOff() {
    var c = PauseCoordinator()
    c.apply(.lowPowerMode(true))
    #expect(c.primaryReason == .lowPowerMode)
    c.apply(.lowPowerMode(false))
    #expect(!c.isPaused)

    var rules = PauseRules()
    rules.pauseInLowPowerMode = false
    var off = PauseCoordinator(rules: rules)
    off.apply(.lowPowerMode(true))
    #expect(!off.isPaused)
  }

  @Test func turningARuleOffLiftsTheHoldItCaused() {
    var c = PauseCoordinator()
    c.apply(.lowPowerMode(true))
    c.apply(.thermal(hot: true))
    c.rules.pauseInLowPowerMode = false
    #expect(c.reasons == [.hot])
    c.rules.pauseWhenHot = false
    #expect(!c.isPaused)
  }

  @Test func sleepOutranksLowPowerModeAsTheReasonShown() {
    var c = PauseCoordinator()
    c.apply(.lowPowerMode(true))
    c.apply(.willSleep)
    #expect(c.primaryReason == .sleeping)
  }

  @Test func settingsSavedBeforeTheNewFieldsKeepTheirValues() throws {
    let old = #"{"keepRefreshing":false,"rules":{"pauseWhenHot":false}}"#
    let settings = try JSONDecoder().decode(SweepSettings.self, from: Data(old.utf8))
    #expect(!settings.keepRefreshing)
    #expect(!settings.rules.pauseWhenHot)
    #expect(settings.rules.pauseInLowPowerMode)
    #expect(settings.menuBar == .symbolAndAge)
  }

  @Test func anUnknownMenuBarStyleFallsBackToTheDefault() throws {
    let settings = try JSONDecoder().decode(SweepSettings.self, from: Data(#"{"menuBar":"sparkles"}"#.utf8))
    #expect(settings.menuBar == .symbolAndAge)
  }

  @Test func suggestsTheFirstUsualCheckout() {
    let present: Set<String> = ["/Users/a/dev/tallo/apps/runner/src/cli.ts", "/Users/a/tallo/apps/runner/src/cli.ts"]
    #expect(RepoLocator.find(home: "/Users/a", fileExists: present.contains) == "~/dev/tallo")
    #expect(RepoLocator.find(home: "/Users/b", fileExists: present.contains) == nil)
  }
}
