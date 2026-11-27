import { fetchSheetRows, updateRange, appendRow, appendRows, batchUpdateRanges } from "./googleSheets";
import { findStudentRow } from "./rosterLookup";
import { getTerm, getPreviousTerm, TERMS } from "./terms";
import { reconcile, STATUS_LABEL, LABEL_TO_FLAG, TERMINAL_STATUSES, CARRY_FORWARD_STATUSES, LEGACY_FLAG_KEYS, SUSPENDED_LABEL } from "./reconcile";
import { readFlagsAt, LAYOUT_FOR_WRITE, parseCampusRows } from "./parse";
import { inheritedTerminalFlags } from "./statusLog";
import { columnIndex } from "./columns";
import { loadTermData } from "./loadTermData";
import { GRADUATION_COHORT_COLUMN } from "./graduationCohort";
import { MAIN_ROSTER_RANGE, NAKURU_ROSTER_RANGE } from "./rosterRange";

// The one status the validity-date field applies to — see lib/terms.ts's
// validityColumn. Read off STATUS_LABEL rather than hardcoding the string,
// so if that label is ever renamed this stays correct automatically.
const IN_SESSION_LABEL = STATUS_LABEL.reported;
const GRADUATED_LABEL = STATUS_LABEL.graduation;

/**
 * Writes a validity date into a live-column term's validityColumn for one
 * student, if that term has one configured. No-op otherwise (including for
 * every other term kind) — safe to call unconditionally.
 *
 * `stampDateReported` controls whether dateReportedColumn also gets
 * today's date. Pass true only when this is a genuine new report — the
 * student's status is transitioning INTO "In Session" from something else
 * (Unmarked, Attachment, Deferred, etc). Pass false when the student was
 * ALREADY "In Session" and this call is just correcting/renewing their
 * validity date (e.g. they updated their lecture card mid-semester) — the
 * original report date must be preserved, not overwritten with today.
 * Callers determine this by checking the student's status BEFORE the
 * status-column write happens (see updateStudentStatus and
 * bulkUploadStatuses, which both capture that beforehand).
 */
async function writeValidityDate(
  term: ReturnType<typeof getTerm>,
  admissionNo: string,
  validityDate: string,
  stampDateReported: boolean
): Promise<void> {
  if (!term || term.source.kind !== "live-column" || !term.source.validityColumn) return;
  const loc = await findStudentRow(admissionNo);
  if (!loc) return;
  const tabName = loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS";
  const updates = [{ range: `${tabName}!${term.source.validityColumn}${loc.sheetRowNumber}`, values: [validityDate] }];
  if (stampDateReported && term.source.dateReportedColumn) {
    const dateReported = new Date().toISOString().slice(0, 10);
    updates.push({ range: `${tabName}!${term.source.dateReportedColumn}${loc.sheetRowNumber}`, values: [dateReported] });
  }
  await batchUpdateRanges(updates);
}

/**
 * Writes the Graduation Cohort year for one student — a single column, not
 * tied to any particular term (see lib/graduationCohort.ts). Safe to call
 * unconditionally alongside any status write; it's the caller's job to only
 * do so when the new status is actually "Graduated".
 */
async function writeGraduationCohort(admissionNo: string, cohortYear: string): Promise<void> {
  const loc = await findStudentRow(admissionNo);
  if (!loc) return;
  const tabName = loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS";
  await updateRange(`${tabName}!${GRADUATION_COHORT_COLUMN}${loc.sheetRowNumber}`, [cohortYear]);
}

export type WriteResult =
  | { ok: true }
  | { ok: false; reason: "terminal-lock"; blockingTerm: string; blockingStatus: string }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "unsupported-term" }
  | { ok: false; reason: "invalid-status" }
  | { ok: false; reason: "suspended-lock" }
  | { ok: false; reason: "suspended-requires-case" };

/**
 * Checks every live term for this student and returns the first one found
 * with a terminal status (Graduated/Dropped), if any. A student who has
 * ever graduated or dropped is locked everywhere unless overridden.
 *
 * Checks "live-column" terms (e.g. Sept-Dec 2026 onward) as well as
 * "live-legacy" ones — a student graduated/dropped purely through a
 * live-column term's status cell, with no legacy flag or Status Log entry
 * anywhere, wasn't being caught here before, which meant the terminal lock
 * could be silently bypassed for exactly the students this feature cares
 * most about (anyone graduating from Sept-Dec 2026 onward).
 */
async function findTerminalBlock(admissionNo: string): Promise<{ term: string; status: string } | null> {
  const loc = await findStudentRow(admissionNo);
  if (loc) {
    for (const term of TERMS) {
      if (term.source.kind === "live-legacy") {
        const flags = readFlagsAt(loc.rawRow, loc.campus, term.source.block);
        const r = reconcile(flags);
        if (r.canonicalStatus !== "UNMARKED" && TERMINAL_STATUSES.includes(r.canonicalStatus)) {
          return { term: term.label, status: STATUS_LABEL[r.canonicalStatus] };
        }
      }
      if (term.source.kind === "live-column") {
        const raw = String(loc.rawRow[columnIndex(term.source.column)] ?? "").trim();
        const key = LABEL_TO_FLAG[raw];
        if (key && TERMINAL_STATUSES.includes(key)) {
          return { term: term.label, status: STATUS_LABEL[key] };
        }
      }
    }
  }

  const logRows = await fetchSheetRows("STATUS LOG!A:D").catch(() => []);
  const latestPerTerm = new Map<string, string>();
  for (let i = 1; i < logRows.length; i++) {
    const [rowAdmission, term, status] = logRows[i] ?? [];
    if (String(rowAdmission) !== admissionNo) continue;
    latestPerTerm.set(String(term), String(status));
  }
  for (const [term, status] of latestPerTerm) {
    const key = LABEL_TO_FLAG[status.trim()];
    if (key && TERMINAL_STATUSES.includes(key)) {
      return { term, status };
    }
  }

  return null;
}

/** Sets a student's status for a term. Enforces the terminal lock unless override is true.
 * If newStatusLabel is "In Session" and validityDate is provided, also writes the lecture
 * card validity date (and auto-stamps date-reported) the same way the Unmarked-list flows do.
 * If newStatusLabel is "Graduated" and graduationCohort is provided, also writes that year
 * to the standalone Graduation Cohort column (see lib/graduationCohort.ts) in the same call. */
export async function updateStudentStatus(opts: {
  admissionNo: string;
  termSlug: string;
  newStatusLabel: string;
  override?: boolean;
  validityDate?: string;
  graduationCohort?: string;
  /** True only when called from the disciplinary-case workflow
   * (lib/discipline/workflow.ts). Suspended can't be set — and a
   * currently-Suspended cell can't be changed — any other way. */
  viaDisciplinaryCase?: boolean;
}): Promise<WriteResult> {
  const { admissionNo, termSlug, newStatusLabel, override, validityDate, graduationCohort, viaDisciplinaryCase } = opts;
  const term = getTerm(termSlug);
  if (!term) return { ok: false, reason: "unsupported-term" };
  const newKey = LABEL_TO_FLAG[newStatusLabel];
  if (!newKey) return { ok: false, reason: "invalid-status" };
  if (newKey === "suspended") {
    if (!viaDisciplinaryCase) return { ok: false, reason: "suspended-requires-case" };
    // Suspended only has a home in a single-column term; the legacy blocks
    // have no column for it and writing there would blank the student's flags.
    if (term.source.kind !== "live-column") return { ok: false, reason: "unsupported-term" };
  }

  if (!override) {
    const blocked = await findTerminalBlock(admissionNo);
    if (blocked) {
      return { ok: false, reason: "terminal-lock", blockingTerm: blocked.term, blockingStatus: blocked.status };
    }
  }

  let result: WriteResult;
  // Captured before any write below, specifically for the live-column
  // branch — this is what lets us tell a genuine new report (status was
  // something else) apart from a mid-semester validity-date correction
  // (status was already "In Session"). See writeValidityDate's docs.
  let wasAlreadyInSession = false;

  if (term.source.kind === "live-legacy") {
    const loc = await findStudentRow(admissionNo);
    if (!loc) return { ok: false, reason: "not-found" };
    const layout = LAYOUT_FOR_WRITE[loc.campus];
    const startCol = term.source.block === "flagsJanApr" ? layout.janApr : layout.mayAug;
    const values = LEGACY_FLAG_KEYS.map((k) =>
      k === newKey ? STATUS_LABEL[newKey] : "-"
    );
    const range = `${loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS"}!${colLetter(startCol)}${loc.sheetRowNumber}:${colLetter(startCol + 7)}${loc.sheetRowNumber}`;
    await updateRange(range, values);
    result = { ok: true };
  } else if (term.source.kind === "live-statuslog") {
    await appendRow("STATUS LOG", [admissionNo, term.source.termLabel, newStatusLabel, new Date().toISOString().slice(0, 10)]);
    result = { ok: true };
  } else if (term.source.kind === "live-column") {
    const loc = await findStudentRow(admissionNo);
    if (!loc) return { ok: false, reason: "not-found" };
    const currentLabel = String(loc.rawRow[columnIndex(term.source.column)] ?? "").trim();
    if (currentLabel === SUSPENDED_LABEL && !viaDisciplinaryCase) {
      return { ok: false, reason: "suspended-lock" };
    }
    wasAlreadyInSession = currentLabel === IN_SESSION_LABEL;
    const tabName = loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS";
    await updateRange(`${tabName}!${term.source.column}${loc.sheetRowNumber}`, [newStatusLabel]);
    result = { ok: true };
  } else {
    return { ok: false, reason: "unsupported-term" }; // static historical terms are read-only
  }

  if (result.ok && newKey === "reported" && validityDate && validityDate.trim()) {
    await writeValidityDate(term, admissionNo, validityDate.trim(), !wasAlreadyInSession);
  }
  if (result.ok && newKey === "graduation" && graduationCohort && graduationCohort.trim()) {
    await writeGraduationCohort(admissionNo, graduationCohort.trim());
  }

  return result;
}

/** Clears every flag except the canonical one for a legacy term's conflict. Never touches Status Log terms (they can't conflict).
 * Logs a RESOLVE LOG row first, capturing exactly what was set before the write — this is what makes a mistaken
 * resolve recoverable: the log has enough to manually restore the previous flags in the sheet if needed. */
export async function resolveLegacyConflict(admissionNo: string, termSlug: string, resolvedBy: string): Promise<WriteResult> {
  const term = getTerm(termSlug);
  if (!term || term.source.kind !== "live-legacy") return { ok: false, reason: "unsupported-term" };

  const loc = await findStudentRow(admissionNo);
  if (!loc) return { ok: false, reason: "not-found" };

  const flags = readFlagsAt(loc.rawRow, loc.campus, term.source.block);
  const r = reconcile(flags);
  if (r.canonicalStatus === "UNMARKED") return { ok: false, reason: "invalid-status" };

  const previousFlags = r.setFlags.map((f) => STATUS_LABEL[f]).join("; ");
  const resolvedTo = STATUS_LABEL[r.canonicalStatus];

  const writeResult = await updateStudentStatus({
    admissionNo,
    termSlug,
    newStatusLabel: resolvedTo,
    override: true, // resolving a conflict never counts as "changing away from" a terminal status
  });

  if (writeResult.ok) {
    await appendRow("RESOLVE LOG", [
      new Date().toISOString(),
      admissionNo,
      term.label,
      previousFlags,
      resolvedTo,
      resolvedBy,
    ]);
  }

  return writeResult;
}

/**
 * Same as resolveLegacyConflict, but for many students at once. Fetches each
 * campus tab ONCE (instead of once per student) and writes every resolved
 * row in a single Sheets API call via batchUpdateRanges — plus one RESOLVE
 * LOG append covering the whole batch. Like the single version, this never
 * triggers the terminal lock — resolving a conflict is never treated as
 * "changing away from" a terminal status.
 */
export async function resolveLegacyConflictsBulk(
  admissionNos: string[],
  termSlug: string,
  resolvedBy: string
): Promise<{ admissionNo: string; result: WriteResult }[]> {
  const term = getTerm(termSlug);
  if (!term || term.source.kind !== "live-legacy") {
    return admissionNos.map((admissionNo) => ({ admissionNo, result: { ok: false, reason: "unsupported-term" } }));
  }

  const [mainRows, nakuruRows] = await Promise.all([
    fetchSheetRows("MAIN CAMPUS!A:Z"),
    fetchSheetRows("NAKURU CAMPUS!A:X"),
  ]);

  const byAdmission = new Map<string, { campus: "MAIN" | "NAKURU"; sheetRowNumber: number; rawRow: any[] }>();
  for (const [campus, rows] of [["MAIN", mainRows], ["NAKURU", nakuruRows]] as const) {
    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      if (row && row[1] != null && String(row[1]).trim() !== "") {
        byAdmission.set(String(row[1]), { campus, sheetRowNumber: i + 1, rawRow: row });
      }
    }
  }

  const results: { admissionNo: string; result: WriteResult }[] = [];
  const updates: { range: string; values: any[] }[] = [];
  const logRows: any[][] = [];

  for (const admissionNo of admissionNos) {
    const loc = byAdmission.get(admissionNo);
    if (!loc) {
      results.push({ admissionNo, result: { ok: false, reason: "not-found" } });
      continue;
    }

    const flags = readFlagsAt(loc.rawRow, loc.campus, term.source.block);
    const r = reconcile(flags);
    if (r.canonicalStatus === "UNMARKED") {
      results.push({ admissionNo, result: { ok: false, reason: "invalid-status" } });
      continue;
    }

    const layout = LAYOUT_FOR_WRITE[loc.campus];
    const startCol = term.source.block === "flagsJanApr" ? layout.janApr : layout.mayAug;
    const winningKey = r.canonicalStatus;
    const values = LEGACY_FLAG_KEYS.map((k) =>
      k === winningKey ? STATUS_LABEL[winningKey] : "-"
    );
    const range = `${loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS"}!${colLetter(startCol)}${loc.sheetRowNumber}:${colLetter(startCol + 7)}${loc.sheetRowNumber}`;
    updates.push({ range, values });
    logRows.push([
      new Date().toISOString(),
      admissionNo,
      term.label,
      r.setFlags.map((f) => STATUS_LABEL[f]).join("; "),
      STATUS_LABEL[winningKey],
      resolvedBy,
    ]);
    results.push({ admissionNo, result: { ok: true } });
  }

  if (updates.length > 0) {
    await batchUpdateRanges(updates);
  }

  if (logRows.length > 0) {
    await appendRows("RESOLVE LOG", logRows);
  }

  return results;
}

/**
 * Sets a status for a student who is currently Unmarked in this term (no
 * status flag/log entry at all yet), from the "Unmarked Students" list.
 * Unlike resolveLegacyConflict (which only ever picks among flags the sheet
 * already has set), this writes a status the registrar chooses from
 * scratch — so it re-verifies the student is still genuinely Unmarked right
 * before writing, to avoid clobbering a status someone else just set.
 * Logs to the same RESOLVE LOG sheet as conflict resolution, with "Unmarked"
 * as the previous value, so both kinds of write share one audit trail.
 */
export async function markUnmarkedStudent(
  admissionNo: string,
  termSlug: string,
  newStatusLabel: string,
  markedBy: string,
  validityDate?: string,
  graduationCohort?: string
): Promise<WriteResult> {
  const term = getTerm(termSlug);
  if (!term) return { ok: false, reason: "unsupported-term" };
  if (!LABEL_TO_FLAG[newStatusLabel]) return { ok: false, reason: "invalid-status" };

  // Only legacy wide-column terms have flag columns to re-check against;
  // Status Log terms treat "no row yet" as Unmarked and can be written directly.
  if (term.source.kind === "live-legacy") {
    const loc = await findStudentRow(admissionNo);
    if (!loc) return { ok: false, reason: "not-found" };
    const flags = readFlagsAt(loc.rawRow, loc.campus, term.source.block);
    const r = reconcile(flags);
    if (r.canonicalStatus !== "UNMARKED") return { ok: false, reason: "invalid-status" };
  }

  // No override: a student who is genuinely terminal-locked elsewhere should
  // still be blocked here, same as the profile page's first attempt.
  const writeResult = await updateStudentStatus({ admissionNo, termSlug, newStatusLabel, graduationCohort });

  if (writeResult.ok) {
    if (newStatusLabel === IN_SESSION_LABEL && validityDate) {
      // Always a genuine new report here — this function only ever runs
      // against a student who was Unmarked a moment ago (re-checked above),
      // never a correction to an already-"In Session" student.
      await writeValidityDate(term, admissionNo, validityDate, true);
    }
    await appendRow("RESOLVE LOG", [
      new Date().toISOString(),
      admissionNo,
      term.label,
      "Unmarked",
      newStatusLabel,
      markedBy,
    ]);
  }

  return writeResult;
}

function colLetter(index0: number): string {
  let n = index0 + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * Bulk-carries Graduated / Dropped / Completed forward from the immediately
 * previous term into THIS term's status column (only valid for a
 * "live-column" term — that's the only kind with a single column to write
 * into). Meant to be run once near the start of each new semester instead
 * of registrars re-entering these three categories by hand, since they
 * essentially never change once set.
 *
 * Only fills in students whose cell for this term is still blank — it
 * never overwrites a value someone already set (manually, via the
 * dashboard, or via a deferment approval), so it's always safe to re-run.
 */
export type CarryForwardResult =
  | { ok: true; updated: string[]; alreadySet: number }
  | { ok: false; reason: "unsupported-term" | "no-previous-term" };

export async function bulkCarryForwardStatuses(termSlug: string): Promise<CarryForwardResult> {
  const term = getTerm(termSlug);
  if (!term || term.source.kind !== "live-column") return { ok: false, reason: "unsupported-term" };

  const previousTerm = getPreviousTerm(termSlug);
  if (!previousTerm) return { ok: false, reason: "no-previous-term" };

  const previousData = await loadTermData(previousTerm.slug);
  if (!previousData) return { ok: false, reason: "no-previous-term" };

  // Which admission numbers resolved to Graduated/Dropped/Completed in the
  // previous term, and under which exact label (so the label written here
  // matches STATUS_LABEL exactly, ready for the next term to read back).
  const carryLabels = new Set(CARRY_FORWARD_STATUSES.map((k) => STATUS_LABEL[k]));
  const candidates = new Map<string, string>();
  for (const [label, students] of Object.entries(previousData.dashboard.studentsByStatus)) {
    if (!carryLabels.has(label)) continue;
    for (const s of students) candidates.set(s.admissionNo, label);
  }

  if (candidates.size === 0) return { ok: true, updated: [], alreadySet: 0 };

  const col = term.source.column;
  const colIdx = columnIndex(col);
  const [mainRows, nakuruRows] = await Promise.all([
    fetchSheetRows(`MAIN CAMPUS!A:${col}`),
    fetchSheetRows(`NAKURU CAMPUS!A:${col}`),
  ]);

  const updates: { range: string; values: any[] }[] = [];
  const updated: string[] = [];
  let alreadySet = 0;

  for (const [tabName, rows] of [["MAIN CAMPUS", mainRows], ["NAKURU CAMPUS", nakuruRows]] as const) {
    for (let i = 2; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      const admissionNo = row[1] != null ? String(row[1]).trim() : "";
      const label = admissionNo ? candidates.get(admissionNo) : undefined;
      if (!label) continue;
      const currentValue = String(row[colIdx] ?? "").trim();
      if (currentValue !== "") {
        alreadySet++;
        continue;
      }
      updates.push({ range: `${tabName}!${col}${i + 1}`, values: [label] });
      updated.push(admissionNo);
    }
  }

  if (updates.length > 0) {
    await batchUpdateRanges(updates);
  }

  return { ok: true, updated, alreadySet };
}

/**
 * Sets many students' statuses at once from an uploaded list — for the
 * "students who were In Session May-Aug and are now on Attachment" kind of
 * case, where the set of students and their new status comes from outside
 * the app (a registrar-curated list) rather than being derivable from a
 * rule. Only valid for a "live-column" term. Unlike bulkCarryForwardStatuses,
 * this DOES overwrite an existing value — that's the point, it's a
 * deliberate reassignment — but it still respects the terminal lock
 * (Graduated/Dropped elsewhere) unless override is set for the whole batch.
 * One row's problem (unknown admission number, bad status, locked student)
 * never blocks the rest of the file — every row gets its own result.
 */
export type BulkUploadOutcome =
  | { admissionNo: string; ok: true }
  | { admissionNo: string; ok: false; reason: "not-found" | "invalid-status" | "terminal-lock" | "duplicate"; detail?: string };

export async function bulkUploadStatuses(
  termSlug: string,
  rows: { admissionNo: string; status: string }[],
  override: boolean,
  validityDate?: string,
  graduationCohort?: string
): Promise<{ ok: true; results: BulkUploadOutcome[] } | { ok: false; reason: "unsupported-term" }> {
  const term = getTerm(termSlug);
  if (!term || term.source.kind !== "live-column") return { ok: false, reason: "unsupported-term" };

  const col = term.source.column;
  const colIdx = columnIndex(col);
  const [mainRows, nakuruRows, logRows] = await Promise.all([
    fetchSheetRows(`MAIN CAMPUS!A:${col}`),
    fetchSheetRows(`NAKURU CAMPUS!A:${col}`),
    override ? Promise.resolve([]) : fetchSheetRows("STATUS LOG!A:D").catch(() => []),
  ]);

  const byAdmission = new Map<
    string,
    { tab: "MAIN CAMPUS" | "NAKURU CAMPUS"; campus: "MAIN" | "NAKURU"; row: number; rawRow: any[] }
  >();
  for (const [tab, campus, rowsArr] of [
    ["MAIN CAMPUS", "MAIN", mainRows],
    ["NAKURU CAMPUS", "NAKURU", nakuruRows],
  ] as const) {
    for (let i = 2; i < rowsArr.length; i++) {
      const r = rowsArr[i];
      if (r && r[1] != null && String(r[1]).trim() !== "") {
        byAdmission.set(String(r[1]).trim(), { tab, campus, row: i + 1, rawRow: r });
      }
    }
  }

  // One-time STATUS LOG read (skipped entirely when overriding), instead of
  // findTerminalBlock's per-student fetch — this file could be hundreds of rows.
  const logByAdmission = new Map<string, Map<string, string>>();
  for (let i = 1; i < logRows.length; i++) {
    const [admissionNo, logTerm, status] = logRows[i] ?? [];
    if (!admissionNo) continue;
    const key = String(admissionNo);
    if (!logByAdmission.has(key)) logByAdmission.set(key, new Map());
    logByAdmission.get(key)!.set(String(logTerm), String(status));
  }

  function terminalBlockFor(loc: { rawRow: any[]; campus: "MAIN" | "NAKURU" }, admissionNo: string) {
    for (const t of TERMS) {
      if (t.source.kind === "live-legacy") {
        const flags = readFlagsAt(loc.rawRow, loc.campus, t.source.block);
        const r = reconcile(flags);
        if (r.canonicalStatus !== "UNMARKED" && TERMINAL_STATUSES.includes(r.canonicalStatus)) {
          return { term: t.label, status: STATUS_LABEL[r.canonicalStatus] };
        }
      }
      if (t.source.kind === "live-column") {
        const idx = columnIndex(t.source.column);
        if (idx >= loc.rawRow.length) continue; // this term's column wasn't fetched for this batch — nothing to check
        const raw = String(loc.rawRow[idx] ?? "").trim();
        const key = LABEL_TO_FLAG[raw];
        if (key && TERMINAL_STATUSES.includes(key)) {
          return { term: t.label, status: STATUS_LABEL[key] };
        }
      }
    }
    for (const [logTerm, status] of logByAdmission.get(admissionNo) ?? []) {
      const key = LABEL_TO_FLAG[status.trim()];
      if (key && TERMINAL_STATUSES.includes(key)) return { term: logTerm, status };
    }
    return null;
  }

  const results: BulkUploadOutcome[] = [];
  const updates: { range: string; values: any[] }[] = [];
  const seen = new Set<string>();
  // Today's date, stamped into dateReportedColumn for every "In Session"
  // row in this batch — captures the day the data was entered, not
  // anything the registrar types in, for accountability.
  const dateReported = new Date().toISOString().slice(0, 10);

  for (const { admissionNo, status } of rows) {
    const adm = admissionNo.trim();
    const val = status.trim();
    if (!adm) continue;

    if (seen.has(adm)) {
      results.push({ admissionNo: adm, ok: false, reason: "duplicate", detail: "duplicate row in file — only the first was applied" });
      continue;
    }
    seen.add(adm);

    if (!LABEL_TO_FLAG[val]) {
      results.push({ admissionNo: adm, ok: false, reason: "invalid-status", detail: `"${val}" isn't a recognized status` });
      continue;
    }
    if (val === SUSPENDED_LABEL) {
      results.push({ admissionNo: adm, ok: false, reason: "invalid-status", detail: "Suspended can only be set by recording a disciplinary case on the student's profile" });
      continue;
    }

    const loc = byAdmission.get(adm);
    if (!loc) {
      results.push({ admissionNo: adm, ok: false, reason: "not-found" });
      continue;
    }
    if (String(loc.rawRow[colIdx] ?? "").trim() === SUSPENDED_LABEL) {
      results.push({ admissionNo: adm, ok: false, reason: "invalid-status", detail: "student is currently suspended — reinstate them through their disciplinary case first" });
      continue;
    }

    if (!override) {
      const blocked = terminalBlockFor(loc, adm);
      if (blocked) {
        results.push({ admissionNo: adm, ok: false, reason: "terminal-lock", detail: `${blocked.status} in ${blocked.term}` });
        continue;
      }
    }

    updates.push({ range: `${loc.tab}!${col}${loc.row}`, values: [val] });
    if (val === IN_SESSION_LABEL && validityDate && term.source.validityColumn) {
      updates.push({ range: `${loc.tab}!${term.source.validityColumn}${loc.row}`, values: [validityDate] });
      // Same rule as updateStudentStatus: only stamp today's date if this
      // row is a genuine new report, not a re-upload correcting/renewing
      // an already-"In Session" student's validity date. loc.rawRow was
      // fetched before this batch's writes, so it still holds the
      // pre-write status.
      const wasAlreadyInSession = String(loc.rawRow[colIdx] ?? "").trim() === IN_SESSION_LABEL;
      if (!wasAlreadyInSession && term.source.dateReportedColumn) {
        updates.push({ range: `${loc.tab}!${term.source.dateReportedColumn}${loc.row}`, values: [dateReported] });
      }
    }
    if (val === GRADUATED_LABEL && graduationCohort && graduationCohort.trim()) {
      updates.push({ range: `${loc.tab}!${GRADUATION_COHORT_COLUMN}${loc.row}`, values: [graduationCohort.trim()] });
    }
    results.push({ admissionNo: adm, ok: true });
  }

  if (updates.length > 0) {
    await batchUpdateRanges(updates);
  }

  return { ok: true, results };
}

/**
 * Sets many currently-Unmarked students to the same status at once — the
 * "select 50 students on the Unmarked list, pick a status, Set All" flow,
 * as an alternative to CSV bulk upload for a quick ad-hoc batch. Delegates
 * to bulkUploadStatuses for a "live-column" term (one batched write); for a
 * "live-legacy" term there's no cheap batch path (each student's flags live
 * in their own 8-column block), so it goes one at a time through the exact
 * same markUnmarkedStudent path the single "Set" button already uses —
 * same "must currently be Unmarked" safety check, same RESOLVE LOG entry.
 */
export type BulkMarkOutcome = { admissionNo: string; ok: true } | { admissionNo: string; ok: false; reason: string; detail?: string };

export async function bulkMarkUnmarked(
  termSlug: string,
  admissionNos: string[],
  status: string,
  markedBy: string,
  validityDate?: string,
  graduationCohort?: string
): Promise<{ ok: true; results: BulkMarkOutcome[] } | { ok: false; reason: string }> {
  const term = getTerm(termSlug);
  if (!term) return { ok: false, reason: "unsupported-term" };
  if (!LABEL_TO_FLAG[status.trim()]) return { ok: false, reason: "invalid-status" };

  if (term.source.kind === "live-column") {
    const rows = admissionNos.map((admissionNo) => ({ admissionNo, status }));
    return bulkUploadStatuses(termSlug, rows, false, validityDate, graduationCohort);
  }

  const results: BulkMarkOutcome[] = [];
  for (const admissionNo of admissionNos) {
    const r = await markUnmarkedStudent(admissionNo, termSlug, status, markedBy, validityDate, graduationCohort);
    results.push(
      r.ok
        ? { admissionNo, ok: true }
        : {
            admissionNo,
            ok: false,
            reason: r.reason,
            detail: r.reason === "terminal-lock" ? `${r.blockingStatus} in ${r.blockingTerm}` : undefined,
          }
    );
  }
  return { ok: true, results };
}

/**
 * Tags a batch of ALREADY-graduated students with a graduation cohort year —
 * pure metadata, doesn't touch any term's status. Built for backfilling the
 * cohorts that predate this column (e.g. the 2023/2024/2026 graduations)
 * and for correcting a cohort tag later. Since it's not a status change,
 * it never trips the terminal lock and never needs an override — the point
 * is precisely to annotate a student who is already (and stays) Graduated.
 *
 * Takes the year per-row (not one year for the whole batch) so a single
 * upload can mix cohorts — e.g. an Excel export with an admission-number
 * column and a year column side by side, one row per student, however
 * many different years appear in it.
 *
 * Each admission number is required to currently resolve to Graduated
 * specifically (not just any terminal status) before being tagged — checked
 * across live-legacy flags, every live-column term, and the retired Status
 * Log, so a typo'd admission number or an actually-Dropped student can't
 * get silently tagged as if they were a graduate. Fetches each roster tab
 * and the Status Log ONCE regardless of batch size, the same way
 * bulkUploadStatuses does, rather than one findStudentRow round-trip per
 * admission number — this is meant to comfortably handle a few hundred
 * names at once (a full cohort list).
 */
export type CohortTagOutcome =
  | { admissionNo: string; cohortYear: string; ok: true }
  | { admissionNo: string; cohortYear: string; ok: false; reason: "not-found" | "not-graduated" | "missing-year" };

export async function bulkTagGraduationCohort(
  rows: { admissionNo: string; cohortYear: string }[]
): Promise<{ ok: true; results: CohortTagOutcome[] }> {
  const [mainRows, nakuruRows, logRows] = await Promise.all([
    fetchSheetRows(MAIN_ROSTER_RANGE),
    fetchSheetRows(NAKURU_ROSTER_RANGE),
    fetchSheetRows("STATUS LOG!A:D").catch(() => []),
  ]);

  const byAdmission = new Map<string, { campus: "MAIN" | "NAKURU"; row: number; rawRow: any[] }>();
  for (const [campus, rowsArr] of [["MAIN", mainRows], ["NAKURU", nakuruRows]] as const) {
    for (let i = 2; i < rowsArr.length; i++) {
      const r = rowsArr[i];
      if (r && r[1] != null && String(r[1]).trim() !== "") {
        byAdmission.set(String(r[1]).trim(), { campus, row: i + 1, rawRow: r });
      }
    }
  }

  const logByAdmission = new Map<string, Map<string, string>>();
  for (let i = 1; i < logRows.length; i++) {
    const [admissionNo, logTerm, status] = logRows[i] ?? [];
    if (!admissionNo) continue;
    const key = String(admissionNo);
    if (!logByAdmission.has(key)) logByAdmission.set(key, new Map());
    logByAdmission.get(key)!.set(String(logTerm), String(status));
  }

  function isGraduated(loc: { rawRow: any[]; campus: "MAIN" | "NAKURU" }, admissionNo: string): boolean {
    for (const t of TERMS) {
      if (t.source.kind === "live-legacy") {
        const flags = readFlagsAt(loc.rawRow, loc.campus, t.source.block);
        if (reconcile(flags).canonicalStatus === "graduation") return true;
      }
      if (t.source.kind === "live-column") {
        const idx = columnIndex(t.source.column);
        if (idx >= loc.rawRow.length) continue;
        const raw = String(loc.rawRow[idx] ?? "").trim();
        if (LABEL_TO_FLAG[raw] === "graduation") return true;
      }
    }
    for (const status of (logByAdmission.get(admissionNo) ?? new Map()).values()) {
      if (LABEL_TO_FLAG[status.trim()] === "graduation") return true;
    }
    return false;
  }

  const results: CohortTagOutcome[] = [];
  const updates: { range: string; values: any[] }[] = [];
  const seen = new Set<string>();

  for (const rowRaw of rows) {
    const admissionNo = rowRaw.admissionNo.trim();
    const cohortYear = rowRaw.cohortYear.trim();
    if (!admissionNo || seen.has(admissionNo)) continue;
    seen.add(admissionNo);

    if (!cohortYear) {
      results.push({ admissionNo, cohortYear, ok: false, reason: "missing-year" });
      continue;
    }
    const loc = byAdmission.get(admissionNo);
    if (!loc) {
      results.push({ admissionNo, cohortYear, ok: false, reason: "not-found" });
      continue;
    }
    if (!isGraduated(loc, admissionNo)) {
      results.push({ admissionNo, cohortYear, ok: false, reason: "not-graduated" });
      continue;
    }
    const tabName = loc.campus === "MAIN" ? "MAIN CAMPUS" : "NAKURU CAMPUS";
    updates.push({ range: `${tabName}!${GRADUATION_COHORT_COLUMN}${loc.row}`, values: [cohortYear] });
    results.push({ admissionNo, cohortYear, ok: true });
  }

  if (updates.length > 0) {
    await batchUpdateRanges(updates);
  }

  return { ok: true, results };
}
