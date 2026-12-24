import Foundation

/// Reads files the sweep writes. A missing file is expected (nil); one that exists but cannot be read throws.
public enum SweepFile {
  public static func readIfPresent(_ url: URL) throws -> Data? {
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    do {
      return try Data(contentsOf: url)
    } catch let error as NSError
      where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError
    {
      return nil
    }
  }
}
