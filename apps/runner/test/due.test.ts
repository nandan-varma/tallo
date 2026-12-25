import { describe, expect, it } from "vitest";
import { deadSources, dueSources, formatDead, type SourceState } from "../src/due.ts";

const configured = [
  { id: "greenhouse:acme", platform: "greenhouse" },
  { id: "greenhouse:dead", platform: "greenhouse" },
  { id: "lever:zed", platform: "lever" },
];
const state = new Map<string, Pick<SourceState, "status" | "lastCompleteRunAt">>([
  ["greenhouse:acme", { status: "active", lastCompleteRunAt: 100 }],
  ["greenhouse:dead", { status: "dead", lastCompleteRunAt: 50 }],
  ["lever:zed", { status: "active", lastCompleteRunAt: null }],
]);
const ids = (list: { id: string }[]) => list.map((s) => s.id);

describe("dueSources", () => {
  it("skips excluded platforms, and excludes nothing by default", () => {
    const all = ids(dueSources(configured, state, { cutoff: 1000 }));
    expect(all).toContain("lever:zed");
    expect(
      ids(dueSources(configured, state, { cutoff: 1000, excludePlatforms: ["lever"] })),
    ).toEqual(["greenhouse:acme"]);
    expect(
      ids(
        dueSources(configured, state, { cutoff: 1000, excludePlatforms: ["lever", "greenhouse"] }),
      ),
    ).toEqual([]);
  });

  it("skips dead boards by default, oldest complete run first", () => {
    expect(ids(dueSources(configured, state, { cutoff: 1000 }))).toEqual([
      "lever:zed",
      "greenhouse:acme",
    ]);
  });

  it("includes dead boards only when asked", () => {
    expect(ids(dueSources(configured, state, { cutoff: 1000, includeDead: true }))).toEqual([
      "lever:zed",
      "greenhouse:dead",
      "greenhouse:acme",
    ]);
  });

  it("an explicit source still skips a dead board unless includeDead", () => {
    expect(dueSources(configured, state, { cutoff: 1000, source: "greenhouse:dead" })).toEqual([]);
    expect(
      ids(
        dueSources(configured, state, {
          cutoff: 1000,
          source: "greenhouse:dead",
          includeDead: true,
        }),
      ),
    ).toEqual(["greenhouse:dead"]);
  });

  it("an explicit source bypasses the staleness cutoff", () => {
    expect(ids(dueSources(configured, state, { cutoff: 0, source: "greenhouse:acme" }))).toEqual([
      "greenhouse:acme",
    ]);
  });

  it("never collects a retiring source, even by name or with includeDead", () => {
    const retiring = new Map(state);
    retiring.set("greenhouse:acme", { status: "retiring", lastCompleteRunAt: null });
    expect(ids(dueSources(configured, retiring, { cutoff: 1000 }))).not.toContain(
      "greenhouse:acme",
    );
    expect(
      ids(
        dueSources(configured, retiring, {
          cutoff: 0,
          source: "greenhouse:acme",
          includeDead: true,
        }),
      ),
    ).toEqual([]);
  });

  it("a source with no state is active and due", () => {
    expect(
      ids(dueSources([{ id: "ashby:new", platform: "ashby" }], new Map(), { cutoff: 1 })),
    ).toEqual(["ashby:new"]);
  });

  it("filters by platform and limit", () => {
    expect(
      ids(
        dueSources(configured, state, { cutoff: 1000, includeDead: true, platform: "greenhouse" }),
      ),
    ).toEqual(["greenhouse:dead", "greenhouse:acme"]);
    expect(ids(dueSources(configured, state, { cutoff: 1000, limit: 1 }))).toEqual(["lever:zed"]);
  });
});

describe("deadSources and formatDead", () => {
  const row = (
    id: string,
    status: "active" | "dead",
    failures = 0,
    lastRunAt: number | null = null,
  ): SourceState => ({
    id,
    company: id.toUpperCase(),
    status,
    listingValidator: null,
    consecutiveFailures: failures,
    lastRunAt,
    lastCompleteRunAt: null,
  });

  it("lists only dead boards, sorted by id", () => {
    const rows = [row("lever:b", "dead", 3), row("lever:ok", "active"), row("ashby:a", "dead", 4)];
    expect(ids(deadSources(rows))).toEqual(["ashby:a", "lever:b"]);
  });

  it("formats one line per dead board, with the 404 count and last run", () => {
    const text = formatDead([row("ashby:a", "dead", 4, Date.UTC(2026, 9, 1) / 1000)]);
    expect(text).toContain("1 dead");
    expect(text).toContain("ashby:a\tASHBY:A\t404 x4\tlast run 2026-10-01");
  });

  it("says so when nothing is dead", () => {
    expect(formatDead([])).toBe("No dead boards.");
  });
});

describe("empty-board back-off", () => {
  const DAY = 86_400;
  const now = 1_000 * DAY;
  const board = { id: "ashby:empty", platform: "ashby" };
  const at = (days: number) => now - days * DAY;
  /** One board with its last complete run `sinceRun` seconds ago. */
  const state = (
    lastPostingsAt: number | null,
    sinceRun: number,
    lastStatus: string | null = "complete",
  ) =>
    new Map([
      [
        board.id,
        {
          status: "active" as const,
          lastCompleteRunAt: now - sinceRun,
          lastStatus,
          lastPostingsAt,
        },
      ],
    ]);
  const dueAt = (s: ReturnType<typeof state>, source?: string) =>
    dueSources([board], s, { cutoff: now - 3600, now, ...(source ? { source } : {}) });

  it("keeps a board with postings in the last week on the normal schedule", () => {
    expect(dueAt(state(at(1), DAY))).toEqual([board]);
  });

  it("runs a board empty for a week every three days", () => {
    expect(dueAt(state(at(10), 2 * DAY))).toEqual([]);
    expect(dueAt(state(at(10), 3 * DAY))).toEqual([board]);
  });

  it("runs a board empty for a month, or never listed, weekly", () => {
    expect(dueAt(state(at(40), 6 * DAY))).toEqual([]);
    expect(dueAt(state(null, 6 * DAY))).toEqual([]);
    expect(dueAt(state(null, 7 * DAY))).toEqual([board]);
  });

  it("never backs off a board whose last run was partial, so failing boards keep daily retries", () => {
    expect(dueAt(state(at(40), DAY, "partial"))).toEqual([board]);
    expect(dueAt(state(at(40), DAY, null))).toEqual([board]);
  });

  it("an explicit source bypasses the back-off", () => {
    expect(dueAt(state(at(40), DAY), board.id)).toEqual([board]);
  });
});

describe("server failure back-off", () => {
  const DAY = 86_400;
  const now = 1_000 * DAY;
  const board = { id: "ashby:fail", platform: "ashby" };
  const rows = (over: Partial<SourceState>) =>
    new Map<string, Pick<SourceState, "status" | "lastCompleteRunAt" | "lastStatus" | "nextDueAt">>(
      [
        [
          board.id,
          {
            status: "active",
            lastCompleteRunAt: now - 10 * DAY,
            ...over,
          },
        ],
      ],
    );
  const dueAt = (state: ReturnType<typeof rows>, source?: string) =>
    dueSources([board], state, { cutoff: now - 3600, now, ...(source ? { source } : {}) });

  it("skips a failed or partial board while nextDueAt is in the future", () => {
    expect(dueAt(rows({ lastStatus: "partial", nextDueAt: now + 3600 }))).toEqual([]);
    expect(dueAt(rows({ lastStatus: "error", nextDueAt: now + 3600 }))).toEqual([]);
  });

  it("runs it once nextDueAt has passed", () => {
    expect(dueAt(rows({ lastStatus: "partial", nextDueAt: now - 1 }))).toEqual([board]);
    expect(dueAt(rows({ lastStatus: "partial", nextDueAt: now }))).toEqual([board]);
    expect(dueAt(rows({ lastStatus: "partial", nextDueAt: null }))).toEqual([board]);
  });

  it("leaves never-run and complete boards unaffected", () => {
    expect(dueAt(rows({ lastStatus: null, nextDueAt: now + 3600 }))).toEqual([board]);
    expect(dueAt(rows({ lastStatus: "complete", nextDueAt: now + 3600 }))).toEqual([board]);
  });

  it("an explicit source bypasses the failure back-off", () => {
    expect(dueAt(rows({ lastStatus: "partial", nextDueAt: now + 3600 }), board.id)).toEqual([
      board,
    ]);
  });
});
