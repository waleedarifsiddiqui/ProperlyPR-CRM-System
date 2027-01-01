/**
 * Unit 4.5b (done rule docs/done/reporting.md 14): what a closed contest
 * keeps in `contests.result`. Kept free of imports so the Drizzle schema and
 * client components can both use it (as src/lib/goal-values.ts).
 */

/** One participant's final line. Names are kept as they were when the contest closed, so the history reads the same later. */
export interface ContestStanding {
  userId: string;
  name: string;
  count: number;
  rank: number;
}

/**
 * The frozen result: the standings over the contest's dates, written once on
 * the first read after the end date (US Eastern) or when an admin cancels a
 * running contest (`cancelled`: the standings so far). `closedOn` is the
 * Eastern date it was written.
 */
export interface ContestResult {
  standings: ContestStanding[];
  cancelled: boolean;
  closedOn: string;
}
