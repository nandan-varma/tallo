import Darwin
import Foundation
import TalloSweepKit

/// The `tallo sweep start` child process the app owns: started from the settings, stopped the way the runner asks
/// (one interrupt drains the boards in flight, a second ends it).
final class SweepProcess {
  struct Exit: Equatable {
    var status: Int32
    /// True when the process was ended by a signal rather than exiting by itself.
    var signalled: Bool

    /// The code `tallo sweep` exits with after a second stop signal, from this app or `tallo sweep stop` + a signal.
    static let interrupted: Int32 = 130

    /// Ended on its own with an error. A deliberate stop, whoever asked for it, is not one.
    var isFailure: Bool { status != 0 && !signalled && status != Self.interrupted }
  }

  private var process: Process?

  var isRunning: Bool { process?.isRunning ?? false }

  /// Starts the command, appending its output to `log`. `onExit` is called on the main actor when it ends.
  /// `priority` is the child's quality of service: utility by default, so macOS runs it on efficiency cores when it
  /// can and it never competes with what the owner is doing.
  func start(
    _ command: SweepCommand, log: URL, priority: QualityOfService = .utility,
    onExit: @escaping @MainActor (Exit) -> Void
  ) throws {
    guard !isRunning else { return }
    let process = Process()
    process.qualityOfService = priority
    process.executableURL = command.executable
    process.arguments = command.arguments
    process.currentDirectoryURL = command.workingDirectory
    process.environment = command.environment
    process.standardInput = FileHandle.nullDevice
    let output = try Self.openForAppending(log)
    process.standardOutput = output
    process.standardError = output
    process.terminationHandler = { finished in
      let exit = Exit(status: finished.terminationStatus, signalled: finished.terminationReason == .uncaughtSignal)
      try? output.close()  // the process is gone; closing its pipe cannot be acted on
      Task { @MainActor in onExit(exit) }
    }
    do {
      try process.run()
    } catch {
      try? output.close()
      throw error
    }
    self.process = process
  }

  /// Asks the sweep to stop: the first call lets boards in flight finish, a second ends it at once.
  func interrupt() {
    guard let process, process.isRunning else { return }
    process.interrupt()
  }

  /// Opens the log with `O_APPEND` so the file can be truncated under the running child and its next write still
  /// lands at the end (not at an offset past the new end).
  private static func openForAppending(_ url: URL) throws -> FileHandle {
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let fd = open(url.path, O_WRONLY | O_APPEND | O_CREAT, mode_t(0o644))
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    return FileHandle(fileDescriptor: fd, closeOnDealloc: false)
  }
}
