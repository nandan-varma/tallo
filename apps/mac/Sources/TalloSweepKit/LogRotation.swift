import Foundation

/// Keeps a process log bounded: past the cap its contents are copied to `<file>.1` (replacing any older `.1`) and
/// the original is truncated to zero. Copytruncate is safe for a writer that opened the log with `O_APPEND`: its next
/// write lands at the new end of the file.
public enum LogRotation {
  /// The size above which a log is rotated.
  public static let maxBytes: Int64 = 20 * 1024 * 1024

  /// How often the app checks a running sweep's log.
  public static let checkInterval: TimeInterval = 60 * 60

  public static func archiveURL(for url: URL) -> URL {
    url.deletingLastPathComponent().appending(path: url.lastPathComponent + ".1")
  }

  /// Rotates `url` if it is larger than `maxBytes`. Returns true when it rotated. Missing files are left alone.
  @discardableResult
  public static func rotateIfNeeded(_ url: URL, over maxBytes: Int64 = LogRotation.maxBytes) throws -> Bool {
    let fm = FileManager.default
    guard let attributes = try? fm.attributesOfItem(atPath: url.path),
      let size = (attributes[.size] as? NSNumber)?.int64Value, size > maxBytes
    else { return false }

    let archive = archiveURL(for: url)
    let temp = url.deletingLastPathComponent().appending(
      path: "\(url.lastPathComponent).1.tmp-\(UUID().uuidString)")
    do {
      try fm.copyItem(at: url, to: temp)
      if fm.fileExists(atPath: archive.path) { try fm.removeItem(at: archive) }
      try fm.moveItem(at: temp, to: archive)
      let handle = try FileHandle(forWritingTo: url)
      do {
        try handle.truncate(atOffset: 0)
        try handle.close()
      } catch {
        try? handle.close()
        throw error
      }
    } catch {
      try? fm.removeItem(at: temp)
      throw error
    }
    return true
  }
}
