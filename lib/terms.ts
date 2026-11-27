/**
 * Every term the dashboard knows about, and where its data comes from.
 * Add a new term here — no other file needs to change for it to show up
 * in the nav and be reachable at /terms/<slug>.
 */
export type TermSource =
  | { kind: "live-legacy"; block: "flagsJanApr" | "flagsMayAug" }
  | { kind: "live-statuslog"; termLabel: string } // matches the "Term" column in the STATUS LOG tab
  | { kind: "live-column"; column: string; validityColumn?: string; dateReportedColumn?: string } // single status column (e.g. "AA") on MAIN CAMPUS / NAKURU CAMPUS; validityColumn is an optional adjacent column for a validity date, only ever written when status is "In Session"; dateReportedColumn is an optional column (immediately after validityColumn) that's auto-stamped with today's date whenever validityColumn is written, for an accountability trail of when the entry was made — never user-entered
  | { kind: "static"; file: string }; // path under /data/historical/

export type TermConfig = {
  slug: string;
  label: string;
  source: TermSource;
};

export const TERMS: TermConfig[] = [
  {
    slug: "jan-apr-2026",
    label: "Jan – Apr 2026",
    source: { kind: "live-legacy", block: "flagsJanApr" },
  },
  {
    slug: "may-aug-2026",
    label: "May – Aug 2026",
    source: { kind: "live-legacy", block: "flagsMayAug" },
  },
  {
    slug: "sept-dec-2026",
    label: "Sept – Dec 2026",
    // As of the Sept-Dec 2026 semester, the STATUS LOG tab is retired in
    // favour of a single "SEPT-DEC 2026 STATUS" column (column AA) added
    // directly to the MAIN CAMPUS and NAKURU CAMPUS tabs — same idea as the
    // Jan-Apr/May-Aug flag columns, just one column instead of eight.
    // validityColumn (AB) holds a lecture-card validity date, but only for
    // students marked "In Session" — see writeStatus.ts's IN_SESSION_LABEL.
    // dateReportedColumn (AC) is auto-stamped with today's date the moment
    // AB is written, so the registrar can always see when that entry was
    // made — this is never a value the user types in themselves.
    source: { kind: "live-column", column: "AA", validityColumn: "AB", dateReportedColumn: "AC" },
  },
  {
    slug: "jan-apr-2027",
    label: "Jan – Apr 2027",
    // Same single-column layout as Sept-Dec 2026. AA/AB/AC belong to Sept-Dec
    // 2026 and AD is the standalone Graduation Cohort column, so this term
    // takes the next three free columns: AE (status), AF (lecture-card
    // validity date), AG (auto-stamped date reported). Add the headers
    // "JAN-APR 2027 STATUS", "JAN-APR 2027 VALIDITY" and "JAN-APR 2027 DATE
    // REPORTED" to AE:AG on BOTH MAIN CAMPUS and NAKURU CAMPUS.
    source: { kind: "live-column", column: "AE", validityColumn: "AF", dateReportedColumn: "AG" },
  },
  // Previous years land here once their Excel files are parsed, e.g.:
  // {
  //   slug: "jan-apr-2025",
  //   label: "Jan – Apr 2025",
  //   source: { kind: "static", file: "jan-apr-2025.json" },
  // },
];

export function getTerm(slug: string): TermConfig | undefined {
  return TERMS.find((t) => t.slug === slug);
}

/** The term immediately before this one in TERMS (chronological order),
 * or undefined if this is the first term on record. Powers the
 * term-over-term trend card on the dashboard. */
export function getPreviousTerm(slug: string): TermConfig | undefined {
  const i = TERMS.findIndex((t) => t.slug === slug);
  if (i <= 0) return undefined;
  return TERMS[i - 1];
}

/**
 * The term slug that "now" falls into, based on the calendar month —
 * Jan-Apr / May-Aug / Sept-Dec trimesters, whatever the current year is.
 * This is computed from the clock rather than hardcoded so the "current"
 * semester rolls over on its own each January/May/September instead of
 * requiring a code change every time a new term starts.
 *
 * Falls back to the most recently defined live (non-static) term if no
 * term has been configured yet for the exact current year/period (e.g.
 * the calendar has rolled into a new trimester or year before that term's
 * config was added to TERMS) — never throws, always returns something.
 */
export function getCurrentTermSlug(referenceDate: Date = new Date()): string {
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth() + 1; // 1-12
  const prefix = month <= 4 ? "jan-apr" : month <= 8 ? "may-aug" : "sept-dec";
  const slug = `${prefix}-${year}`;
  if (TERMS.some((t) => t.slug === slug)) return slug;

  const liveTerms = TERMS.filter((t) => t.source.kind !== "static");
  return (liveTerms[liveTerms.length - 1] ?? TERMS[TERMS.length - 1]).slug;
}

export function getDefaultTerm(): TermConfig {
  const slug = getCurrentTermSlug();
  return getTerm(slug) ?? TERMS[TERMS.length - 1];
}

/**
 * A term's year and the month its period ends in — used to tell whether a
 * student's Intake/Year falls after this term (i.e. they hadn't joined yet).
 * Returns null for static historical snapshots, which are already fixed and
 * don't need this filtering applied at load time.
 */
export function getTermPeriod(term: TermConfig): { year: number; endMonth: number } | null {
  const yearMatch = term.slug.match(/(\d{4})/);
  if (!yearMatch) return null;
  const year = Number(yearMatch[1]);
  if (term.source.kind === "live-legacy") {
    return { year, endMonth: term.source.block === "flagsJanApr" ? 4 : 8 };
  }
  if (term.source.kind === "live-column") {
    // Single-column terms cover any trimester, so read the period off the
    // slug (jan-apr-2027 ends in April, not December) — otherwise students
    // from the later May/Sept intakes of the same year would be counted in
    // this term's roster before they had joined.
    const endMonth = term.slug.startsWith("jan-apr") ? 4 : term.slug.startsWith("may-aug") ? 8 : 12;
    return { year, endMonth };
  }
  if (term.source.kind === "live-statuslog") {
    return { year, endMonth: 12 };
  }
  return null;
}
