/** Cron schedules in `wrangler.json`'s `triggers.crons` (checked by the config test). */
export const COLLECT_CRON = "*/5 * * * *";
export const HOUSEKEEPING_CRON = "17 * * * *";

/** True only for the exact enable value; the scheduled collection tick does nothing at all otherwise. */
export const collectTickEnabled = (env: { COLLECT_ENABLED?: string }): boolean =>
  env.COLLECT_ENABLED === "1";

/** The configured crons minus the five-minute collection tick unless the switch is on. */
export const activeCrons = (crons: readonly string[], collectEnabled: boolean): string[] =>
  crons.filter((schedule) => schedule !== COLLECT_CRON || collectEnabled);
