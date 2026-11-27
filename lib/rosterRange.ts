import { TERMS } from "./terms";
import { columnIndex, columnLetter } from "./columns";
import { GRADUATION_COHORT_COLUMN } from "./graduationCohort";

/**
 * The right-most roster column any part of the app needs to read: the
 * furthest of the Graduation Cohort column and every live-column term's
 * status / validity / date-reported columns (see lib/terms.ts).
 *
 * Derived from the term config, so adding a new term to TERMS widens every
 * "MAIN CAMPUS!A:<end>" / "NAKURU CAMPUS!A:<end>" read automatically — no
 * hardcoded range to remember to update each semester.
 */
function computeLastColumnIndex(): number {
  let max = columnIndex(GRADUATION_COHORT_COLUMN);
  for (const t of TERMS) {
    if (t.source.kind !== "live-column") continue;
    for (const c of [t.source.column, t.source.validityColumn, t.source.dateReportedColumn]) {
      if (c) max = Math.max(max, columnIndex(c));
    }
  }
  return max;
}

export const ROSTER_LAST_COLUMN = columnLetter(computeLastColumnIndex());
export const MAIN_ROSTER_RANGE = `MAIN CAMPUS!A:${ROSTER_LAST_COLUMN}`;
export const NAKURU_ROSTER_RANGE = `NAKURU CAMPUS!A:${ROSTER_LAST_COLUMN}`;
