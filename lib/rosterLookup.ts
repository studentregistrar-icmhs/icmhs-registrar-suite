import { fetchSheetRows } from "./googleSheets";
import { Campus, LAYOUT_FOR_WRITE } from "./parse";
import { MAIN_ROSTER_RANGE, NAKURU_ROSTER_RANGE } from "./rosterRange";

export type RowLocation = { campus: Campus; sheetRowNumber: number; rawRow: any[] };

// Ranges must reach every term's status/validity/date-reported column and the
// Graduation Cohort column, or they wouldn't be readable from rawRow. The end
// column is derived from lib/terms.ts (see lib/rosterRange.ts), so adding a
// new term widens it automatically. Write calls in lib/writeStatus.ts address
// columns by letter, not by rawRow index, so they aren't affected by this.
const TABS: { campus: Campus; range: string; admissionCol: number }[] = [
  { campus: "MAIN", range: MAIN_ROSTER_RANGE, admissionCol: 1 },
  { campus: "NAKURU", range: NAKURU_ROSTER_RANGE, admissionCol: 1 },
];

/**
 * Locates a student's row by admission number. Returns the 1-indexed
 * sheet row number (for A1-notation writes) and which campus tab they're on.
 */
export async function findStudentRow(admissionNo: string): Promise<RowLocation | null> {
  for (const tab of TABS) {
    const rows = await fetchSheetRows(tab.range);
    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      if (row && String(row[tab.admissionCol]) === admissionNo) {
        return { campus: tab.campus, sheetRowNumber: i + 1, rawRow: row };
      }
    }
  }
  return null;
}

/**
 * Bulk campus lookup for a list of admission numbers — one fetch per
 * campus tab regardless of list size, rather than one findStudentRow
 * round-trip per student. Used to enforce campus-scoped permissions on
 * batch write routes (e.g. bulk-marking several Unmarked students at
 * once) without an expensive per-student lookup.
 */
export async function campusForAdmissionNumbers(admissionNos: string[]): Promise<Map<string, Campus>> {
  const wanted = new Set(admissionNos);
  const result = new Map<string, Campus>();
  for (const tab of TABS) {
    const rows = await fetchSheetRows(tab.range);
    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      const adm = row ? String(row[tab.admissionCol]) : "";
      if (adm && wanted.has(adm)) result.set(adm, tab.campus);
    }
  }
  return result;
}

/**
 * Same idea as campusForAdmissionNumbers, but also returns each student's
 * course code — needed to enforce department-scoped permissions (e.g. an
 * HOD account) on batch write routes without an expensive per-student
 * findStudentRow round-trip. Department itself is derived from courseCode
 * by the caller (via lib/departments.ts's getDepartment), same as
 * everywhere else in the app that needs a student's department.
 */
export async function campusAndCourseForAdmissionNumbers(
  admissionNos: string[]
): Promise<Map<string, { campus: Campus; courseCode: string }>> {
  const wanted = new Set(admissionNos);
  const result = new Map<string, { campus: Campus; courseCode: string }>();
  for (const tab of TABS) {
    const rows = await fetchSheetRows(tab.range);
    const courseCodeCol = LAYOUT_FOR_WRITE[tab.campus].courseCode;
    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      const adm = row ? String(row[tab.admissionCol]) : "";
      if (adm && wanted.has(adm)) {
        result.set(adm, { campus: tab.campus, courseCode: String(row[courseCodeCol] ?? "").trim() });
      }
    }
  }
  return result;
}
