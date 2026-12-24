import os

/// Loggers for failures the app shows the owner: sweep files that cannot be read (or saved) and the model's own
/// surfaced errors. Lines land in Console under the app's subsystem.
public enum SweepLog {
  public static let files = Logger(subsystem: "dev.nandan.TalloSweep", category: "SweepFiles")
  public static let model = Logger(subsystem: "dev.nandan.TalloSweep", category: "SweepModel")
}
