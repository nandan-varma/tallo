import type { SiteStats } from "@tallo/contracts";
import { Card as UICard } from "@/components/ui/card";

const nf = new Intl.NumberFormat("en-US");
const num = (n: number) => nf.format(Math.round(n));
const pct = (share: number) => `${nf.format(Math.round(share * 100))}%`;
const ratio = (part: number, whole: number) => (whole ? part / whole : 0);

const DATE = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const stamp = (epoch: number) => `${DATE.format(new Date(epoch * 1000))} UTC`;

const DAY = 24 * 3600;

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <UICard size="sm" className="grid content-start gap-1 px-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tracking-tight tabular-nums">{value}</dd>
    </UICard>
  );
}

function Section({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead?: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="grid gap-4">
      <div className="grid gap-1">
        <h2 id={id} className="text-base font-semibold tracking-tight">
          {title}
        </h2>
        {lead ? <p className="text-sm text-muted-foreground">{lead}</p> : null}
      </div>
      {children}
    </section>
  );
}

function Meter({ label, count, total }: { label: string; count: number; total: number }) {
  const share = ratio(count, total);
  const value = pct(share);
  return (
    <div className="grid gap-2 rounded-xl border bg-card p-4">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm">{label}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">{value}</span>
      </div>
      <div
        role="progressbar"
        aria-label={`${label}: ${value}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        className="h-2 rounded-full bg-border"
      >
        <div className="h-2 rounded-full bg-foreground/80" style={{ width: `${share * 100}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        {num(count)} of {num(total)} boards
      </p>
    </div>
  );
}

function PlatformHealth({ stats }: { stats: SiteStats }) {
  const rows = [...stats.byPlatform].sort(
    (a, b) => b.boards - a.boards || b.open - a.open || a.platform.localeCompare(b.platform),
  );
  if (rows.length === 0) {
    return (
      <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
        No platforms yet.
      </p>
    );
  }
  const health = stats.health.byPlatform;
  return (
    <>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <table className="w-full min-w-[32rem] border-collapse text-sm">
          <caption className="sr-only">
            Boards, open jobs, seven-day listing share, failing and partial boards by platform
          </caption>
          <thead>
            <tr className="border-b text-xs text-muted-foreground">
              <th scope="col" className="px-4 py-2 text-left font-medium">
                Platform
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Boards
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Open jobs
              </th>
              <th scope="col" className="px-3 py-2 text-right font-medium">
                Listed 7d
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                Failing
              </th>
              <th scope="col" className="px-4 py-2 text-right font-medium">
                Partial
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const h = health[p.platform];
              const boards = h?.boards ?? p.boards;
              return (
                <tr key={p.platform} className="border-b last:border-b-0">
                  <th scope="row" className="px-4 py-2 text-left font-medium whitespace-nowrap">
                    {p.platform}
                  </th>
                  <td className="px-3 py-2 text-right tabular-nums">{num(boards)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{num(p.open)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {h ? (
                      <>
                        {pct(ratio(h.listed7d, boards))}
                        <span className="sr-only">
                          {" "}
                          ({num(h.listed7d)} of {num(boards)} boards listed in the last 7 days)
                        </span>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td
                    className={`px-4 py-2 text-right tabular-nums${h && h.failing > 0 ? " font-medium" : ""}`}
                  >
                    {h ? (
                      h.failing > 0 ? (
                        num(h.failing)
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )
                    ) : (
                      "—"
                    )}
                  </td>
                  <td
                    className={`px-4 py-2 text-right tabular-nums${h && h.partial > 0 ? " font-medium" : ""}`}
                  >
                    {h ? (
                      h.partial > 0 ? (
                        num(h.partial)
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Listed 7d is the share of each platform's boards listed in the last 7 days.
      </p>
    </>
  );
}

export function StatusPage({ stats }: { stats: SiteStats | null }) {
  return (
    <div className="mx-auto grid max-w-3xl gap-8 px-4 py-8 sm:px-6 sm:py-12">
      <header className="grid gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Tallo status</h1>
        <p className="max-w-prose text-muted-foreground">
          Catalog size, collection freshness and platform health.
        </p>
        {stats ? (
          <p className="text-sm text-muted-foreground">
            Snapshot{" "}
            <time dateTime={new Date(stats.asOf * 1000).toISOString()}>{stamp(stats.asOf)}</time>
            {" · "}
            Catalog counted{" "}
            <time dateTime={new Date(stats.catalogAsOf * 1000).toISOString()}>
              {stamp(stats.catalogAsOf)}
            </time>
            .
          </p>
        ) : null}
      </header>

      {stats ? <Body stats={stats} /> : <Unavailable />}
    </div>
  );
}

function Unavailable() {
  return (
    <div role="status" className="rounded-xl border bg-card p-6">
      <p className="font-medium">The numbers are not available right now.</p>
      <p className="mt-1 text-sm text-muted-foreground">
        The catalog is fine to search; only this snapshot could not be read. Try again in a few
        minutes.
      </p>
    </div>
  );
}

function Body({ stats }: { stats: SiteStats }) {
  const f = stats.freshness;
  const recent = f.newestRunAt !== null && stats.asOf - f.newestRunAt < DAY;
  const hasDay = f.listed1d !== undefined;
  return (
    <>
      <Section id="catalog" title="Catalog">
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Stat label="Open jobs" value={num(stats.openJobs)} />
          <Stat label="Boards" value={num(stats.boards)} />
          <Stat label="Platforms" value={num(stats.platforms)} />
        </dl>
      </Section>

      <Section
        id="freshness"
        title="Freshness"
        lead="Postings from a board that has not listed for 14 days are hidden from search."
      >
        <div className={`grid gap-3${hasDay ? " sm:grid-cols-2" : ""}`}>
          {f.listed1d !== undefined ? (
            <Meter label="Listed in the last day" count={f.listed1d} total={stats.boards} />
          ) : null}
          <Meter label="Listed in the last 7 days" count={f.listed7d} total={stats.boards} />
        </div>
        <p
          role="status"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border bg-card px-4 py-3 text-sm"
        >
          <span
            aria-hidden="true"
            className={`size-2.5 shrink-0 rounded-full ${
              f.newestRunAt === null
                ? "bg-muted-foreground/50"
                : recent
                  ? "bg-emerald-500"
                  : "bg-amber-500"
            }`}
          />
          {f.newestRunAt ? (
            <>
              <span>
                Last collection run{" "}
                <time dateTime={new Date(f.newestRunAt * 1000).toISOString()}>
                  {stamp(f.newestRunAt)}
                </time>
              </span>
              <span className="text-muted-foreground">
                {recent
                  ? "within a day of this snapshot"
                  : "more than a day before this snapshot; postings hide after 14 days without one"}
              </span>
            </>
          ) : (
            <span>No collection run yet</span>
          )}
        </p>
      </Section>

      <Section
        id="platforms"
        title="Platforms"
        lead={`Collection health by applicant tracking system. ${num(stats.health.failing)} boards have recent failures; ${num(stats.health.partial)} have partial runs; ${num(stats.health.dead)} retired.`}
      >
        <PlatformHealth stats={stats} />
      </Section>
    </>
  );
}
