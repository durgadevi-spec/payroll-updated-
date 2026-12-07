// Payslips are READ-ONLY views of the payroll. The Payroll screen always shows the live,
// up-to-date figures (LMS leaves, timesheets, punches, OD, permissions...), but the copy
// stored in payroll_items can be older. This helper overlays the live figures onto the
// payslip's item for DISPLAY / EMAIL ONLY. It never writes anything to the database.

const LIVE_FIELDS = [
  'unpaid_leaves',
  'missing_timesheets',
  'timesheet_deduction',
  'missing_punches',
  'missing_punch_deduction',
  'permission_hours',
  'permission_deduction',
  'hourly_short_hours',
  'hourly_deduction',
  'advance_deduction',
  'net_salary',
] as const;

const isNum = (v: unknown) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

export function applyLiveFigures<T extends Record<string, any>>(item: T, live: Record<string, any> | null | undefined): T {
  if (!item || !live) return item;
  const out: Record<string, any> = { ...item };
  for (const f of LIVE_FIELDS) {
    if (isNum(live[f])) out[f] = Number(live[f]);
  }
  if (isNum(live.leave_deduction)) {
    // The Payroll screen deducts "sandwich" Sundays separately; the payslip has no separate
    // line for it, so it is shown inside the leave / LOP deduction so the totals still add up.
    const sandwich = isNum(live.sandwich_deduction_amount) ? Number(live.sandwich_deduction_amount) : 0;
    out.leave_deduction = Math.round((Number(live.leave_deduction) + sandwich) * 100) / 100;
  }
  return out as T;
}