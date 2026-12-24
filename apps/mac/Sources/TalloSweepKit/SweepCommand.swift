import Foundation

/// A problem that stops the sweep from starting, with what to do about it.
public enum SetupProblem: Equatable, Sendable, Identifiable {
  case repoMissing(String)
  case runnerMissing(String)
  case nodeMissing
  case credentialsMissing(String)

  public var id: String { message }

  public var message: String {
    switch self {
    case .repoMissing(let path): "The tallo folder was not found at \(path)."
    case .runnerMissing(let path): "There is no runner at \(path)."
    case .nodeMissing: "Node was not found."
    case .credentialsMissing(let path): "There is no .env with the API address and token at \(path)."
    }
  }

  public var fix: String {
    switch self {
    case .repoMissing: "Choose the folder in Settings."
    case .runnerMissing: "Choose the root of the tallo repository in Settings."
    case .nodeMissing: "Install Node (brew install node) or choose it in Settings."
    case .credentialsMissing: "Create apps/runner/.env with TALLO_API_URL and TALLO_INGEST_TOKEN."
    }
  }
}

/// The exact command that starts the sweep, built from the settings. Pure, so it can be checked without running it.
public struct SweepCommand: Equatable, Sendable {
  public var executable: URL
  public var arguments: [String]
  public var workingDirectory: URL
  public var environment: [String: String]

  /// What to run: the sweep, a read-only look at what a pass would take, or one board by hand.
  public enum Kind: Equatable, Sendable {
    case sweep
    /// `sweep start --dry-run`: one list query, collects nothing, refreshes the freshness files.
    case dryRun
    /// `sync --source <id>`: collect one board now.
    case board(String)
  }

  /// Builds the command, or says everything that is wrong with the setup.
  public static func make(
    settings: SweepSettings,
    paths: SweepPaths,
    kind: Kind = .sweep,
    environment base: [String: String] = ProcessInfo.processInfo.environment,
    fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) },
    isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
  ) -> Result<SweepCommand, SetupFailure> {
    let repo = NSString(string: settings.repoPath).expandingTildeInPath
    let runner = repo + "/apps/runner"
    var problems: [SetupProblem] = []
    if !fileExists(repo) {
      problems.append(.repoMissing(repo))
    } else if !fileExists(runner + "/src/cli.ts") {
      problems.append(.runnerMissing(runner + "/src/cli.ts"))
    } else if !fileExists(runner + "/.env") {
      problems.append(.credentialsMissing(runner + "/.env"))
    }
    let node = NodeLocator.find(preferred: settings.nodePath, path: base["PATH"], isExecutable: isExecutable)
    if node == nil { problems.append(.nodeMissing) }
    guard problems.isEmpty, let node else { return .failure(SetupFailure(problems: problems)) }

    var arguments = ["--max-http-header-size=65536", "src/cli.ts"]
    switch kind {
    case .sweep, .dryRun:
      arguments += [
        "sweep", "start", "--stale-hours", String(max(0, settings.staleHours)),
        "--heavy-stale-hours", String(max(0, settings.heavyStaleHours)), "--dir", paths.directory.path,
      ]
      // The app holds the keep-awake assertion itself, so pausing lets the Mac sleep.
      if kind == .sweep { arguments.append("--no-caffeinate") } else { arguments.append("--dry-run") }
      // A dry run looks at every lane, so the catalogue numbers do not depend on the lanes chosen for the sweep.
      if kind == .sweep { arguments += settings.lanes }
    case .board(let id):
      arguments += ["sync", "--source", id]
    }
    var environment = base
    environment["PATH"] = Self.path(prepending: [(node as NSString).deletingLastPathComponent], to: base["PATH"])
    environment["TALLO_SWEEP_DIR"] = paths.directory.path
    return .success(
      SweepCommand(
        executable: URL(fileURLWithPath: node), arguments: arguments,
        workingDirectory: URL(fileURLWithPath: runner, isDirectory: true), environment: environment))
  }

  /// A PATH that starts with `directories` (Homebrew's, for the tools the runner calls), without repeats.
  static func path(prepending directories: [String], to existing: String?) -> String {
    var seen = Set<String>()
    let all = directories + ["/opt/homebrew/bin", "/usr/local/bin"] + (existing ?? "/usr/bin:/bin").split(separator: ":").map(String.init)
    return all.filter { seen.insert($0).inserted }.joined(separator: ":")
  }
}

public struct SetupFailure: Error, Equatable, Sendable {
  public var problems: [SetupProblem]
  public init(problems: [SetupProblem]) { self.problems = problems }
}

/// Finds a tallo checkout to suggest when the chosen folder is wrong. It only suggests: the owner confirms.
public enum RepoLocator {
  /// Where a tallo checkout usually lives, relative to the home folder.
  public static let usual = ["dev/tallo", "dev/web/tallo", "Developer/tallo", "code/tallo", "src/tallo", "Projects/tallo", "tallo"]

  /// The first usual place with a runner in it, as a `~` path.
  public static func find(
    home: String = FileManager.default.homeDirectoryForCurrentUser.path,
    fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> String? {
    usual.first { fileExists("\(home)/\($0)/apps/runner/src/cli.ts") }.map { "~/\($0)" }
  }
}

/// Finds a Node to run the runner with.
public enum NodeLocator {
  public static func find(
    preferred: String, path: String?, isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
  ) -> String? {
    let chosen = NSString(string: preferred).expandingTildeInPath
    if !chosen.isEmpty, isExecutable(chosen) { return chosen }
    let fromPath = (path ?? "").split(separator: ":").map { "\($0)/node" }
    let candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node"] + fromPath
    return candidates.first(where: isExecutable)
  }
}
