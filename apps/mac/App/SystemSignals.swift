import AppKit
import Foundation
import IOKit.ps
import Network
import TalloSweepKit

/// What the Mac reports that can pause the sweep: sleep and wake, the network, the battery, Low Power Mode and the
/// heat, as one stream of `PauseCoordinator` events. Every source is a system notification: nothing here wakes up on
/// a timer. Nothing here decides anything.
final class SystemSignals {
  /// All events, until the consuming task is cancelled. Starts with the current battery, power mode and heat.
  func events() -> AsyncStream<PauseCoordinator.Event> {
    AsyncStream { continuation in
      let workspace = NSWorkspace.shared.notificationCenter
      let watchers: [Task<Void, Never>] = [
        Task {
          for await _ in workspace.notifications(named: NSWorkspace.willSleepNotification) {
            continuation.yield(.willSleep)
          }
        },
        Task {
          for await _ in workspace.notifications(named: NSWorkspace.didWakeNotification) {
            continuation.yield(.didWake)
            // Power and heat may have changed while asleep without a notification reaching the app.
            if let battery = Self.battery() { continuation.yield(battery) }
            continuation.yield(Self.lowPowerMode())
            continuation.yield(Self.thermal())
          }
        },
        Task {
          for await _ in NotificationCenter.default.notifications(named: ProcessInfo.thermalStateDidChangeNotification) {
            continuation.yield(Self.thermal())
          }
        },
        Task {
          for await _ in NotificationCenter.default.notifications(named: .NSProcessInfoPowerStateDidChange) {
            continuation.yield(Self.lowPowerMode())
          }
        },
        Task {
          for await path in NWPathMonitor() { continuation.yield(.network(online: path.status == .satisfied)) }
        },
      ]
      let power = PowerSourceWatcher { if let battery = Self.battery() { continuation.yield(battery) } }
      if let battery = Self.battery() { continuation.yield(battery) }
      continuation.yield(Self.lowPowerMode())
      continuation.yield(Self.thermal())
      continuation.onTermination = { _ in
        watchers.forEach { $0.cancel() }
        Task { @MainActor in power.stop() }
      }
    }
  }

  /// How the Mac is right now (battery, Low Power Mode, heat), for applying a rule the moment it is switched on.
  static func current() -> [PauseCoordinator.Event] {
    [battery(), lowPowerMode(), thermal()].compactMap { $0 }
  }

  private static func thermal() -> PauseCoordinator.Event {
    let state = ProcessInfo.processInfo.thermalState
    return .thermal(hot: state == .serious || state == .critical)
  }

  private static func lowPowerMode() -> PauseCoordinator.Event {
    .lowPowerMode(ProcessInfo.processInfo.isLowPowerModeEnabled)
  }

  /// The internal battery's charge and whether the Mac is on power; nil on a Mac without a battery.
  private static func battery() -> PauseCoordinator.Event? {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let sources = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef]
    else { return nil }
    for source in sources {
      guard let description = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any],
        description[kIOPSTypeKey] as? String == kIOPSInternalBatteryType,
        let current = description[kIOPSCurrentCapacityKey] as? Int,
        let maximum = description[kIOPSMaxCapacityKey] as? Int, maximum > 0
      else { continue }
      let onPower = description[kIOPSPowerSourceStateKey] as? String == kIOPSACPowerValue
      return .battery(percent: current * 100 / maximum, onPower: onPower)
    }
    return nil
  }
}

/// Calls back when a power source changes (plugged in, unplugged, the charge moved), through IOKit's run-loop
/// notification instead of polling the battery.
@MainActor
private final class PowerSourceWatcher {
  private let onChange: () -> Void
  private var source: CFRunLoopSource?

  init(onChange: @escaping () -> Void) {
    self.onChange = onChange
    let context = Unmanaged.passUnretained(self).toOpaque()
    guard
      let source = IOPSNotificationCreateRunLoopSource(
        { context in
          guard let context else { return }
          let watcher = Unmanaged<PowerSourceWatcher>.fromOpaque(context).takeUnretainedValue()
          MainActor.assumeIsolated { watcher.onChange() }
        }, context)?.takeRetainedValue()
    else { return }
    self.source = source
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  }

  func stop() {
    guard let source else { return }
    CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
    self.source = nil
  }
}
