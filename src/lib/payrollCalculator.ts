export type CalculationType = 'monthly' | 'custom' | 'working_days';

export interface PayrollCalculationInput {
  monthlySalary: number;
  workingDays: number;       // Working days (used as fallback if calendarDays not provided)
  calendarDays?: number;     // Actual calendar days in the month (30/31) — used for per-day rate
  unpaidLeaves: number;
  missingTimesheets: number;
  missingPunches?: number;
  bonus: number;
  pfRate: number;
  esiRate: number;
  esiLimit: number;
  taxRate: number;
  loanDeduction: number;
  advanceDeduction?: number;
  sundayWorkDays?: number;
  calculationType?: CalculationType;
  customDays?: number;
  permissionHours?: number;
  sundayDeductions?: number;
  hourlyDeductionAmount?: number; // Pre-calculated deduction for daily biometric hours short of 9h (not covered by LMS permission / monthly 3h allowance)
}

export interface PayrollCalculationResult {
  monthlySalary: number;
  leaveDeduction: number;
  timesheetDeduction: number;
  missingPunchDeduction: number;
  pfDeduction: number;
  esiDeduction: number;
  taxDeduction: number;
  loanDeduction: number;
  advanceDeduction: number;
  sundayWorkEarnings: number;
  bonus: number;
  grossEarnings: number;
  totalDeductions: number;
  netSalary: number;
  permissionHours: number;
  permissionDeduction: number;
  sundayDeductionAmount: number;
  hourlyDeductionAmount: number;
}

export interface HourlyExcessDeductionBreakdown {
  totalHours: number;
  fullDayBlocks: number;
  halfDayBlocks: number;
  remainingHours: number;
  fullDayDeduction: number;
  halfDayDeduction: number;
  remainingHoursDeduction: number;
  totalDeduction: number;
  // Optional: set only when the late-arrival half-day rule (11th late arrival) applied.
  // Those half-days are already inside the leave deduction (unpaid half days), never in totalDeduction.
  lateHalfDay?: LateHalfDayInfo;
}

export interface LateHalfDayInfo {
  lateArrivalCount: number;
  halfDayCount: number;
  halfDayDeduction: number;
  dates: string[];
}

export function buildLateHalfDayInfo(
  summary: { lateArrivalCount?: number; lateHalfDayApplied?: boolean; lateHalfDayCount?: number; lateHalfDayDates?: string[] } | undefined,
  perDaySalary: number
): LateHalfDayInfo | undefined {
  if (!summary?.lateHalfDayApplied || !(summary.lateHalfDayCount || 0)) return undefined;
  const count = summary.lateHalfDayCount || 0;
  return {
    lateArrivalCount: summary.lateArrivalCount || 0,
    halfDayCount: count,
    halfDayDeduction: Math.round((count * perDaySalary / 2 + Number.EPSILON) * 100) / 100,
    dates: summary.lateHalfDayDates || [],
  };
}

export function calculateHourlyExcessDeduction(
  totalHours: number,
  perDaySalary: number
): HourlyExcessDeductionBreakdown {
  const excessHours = Math.max(0, Math.round(totalHours * 100) / 100);
  const fullDayBlocks = Math.floor((excessHours + Number.EPSILON) / 8);
  const hoursAfterFullDays = Math.round((excessHours - fullDayBlocks * 8) * 100) / 100;
  const halfDayBlocks = Math.floor((hoursAfterFullDays + Number.EPSILON) / 4);
  const remainingHours = Math.round((hoursAfterFullDays - halfDayBlocks * 4) * 100) / 100;
  const roundMoney = (amount: number) => Math.round((amount + Number.EPSILON) * 100) / 100;

  const fullDayDeduction = roundMoney(fullDayBlocks * perDaySalary);
  const halfDayDeduction = roundMoney(halfDayBlocks * perDaySalary / 2);
  const remainingHoursDeduction = roundMoney(remainingHours * perDaySalary / 9);

  return {
    totalHours: excessHours,
    fullDayBlocks,
    halfDayBlocks,
    remainingHours,
    fullDayDeduction,
    halfDayDeduction,
    remainingHoursDeduction,
    totalDeduction: roundMoney(fullDayDeduction + halfDayDeduction + remainingHoursDeduction),
  };
}

export function calculatePayroll(input: PayrollCalculationInput): PayrollCalculationResult {
  const {
    monthlySalary,
    workingDays: settingsWorkingDays,
    calendarDays,
    unpaidLeaves,
    missingTimesheets,
    missingPunches = 0,
    bonus,
    pfRate,
    esiRate,
    esiLimit,
    taxRate,
    loanDeduction,
    advanceDeduction = 0,
    sundayWorkDays = 0,
    calculationType = 'monthly',
    customDays = 0,
    permissionHours = 0,
    sundayDeductions = 0,
    hourlyDeductionAmount = 0,
  } = input;

  // Determination of days for per-day rate calculation
  let daysForRate = calendarDays ?? settingsWorkingDays;
  let daysToCalculateFor = daysForRate; // Default to full period

  if (calculationType === 'custom' && customDays > 0) {
    // Salary calculated for specific number of days
    daysToCalculateFor = customDays;
  } else if (calculationType === 'working_days') {
    // Salary calculated based on working days (excluding Sundays)
    daysForRate = settingsWorkingDays;
    daysToCalculateFor = settingsWorkingDays;
  }

  const perDaySalary = monthlySalary / daysForRate;
  const baseSalary = perDaySalary * daysToCalculateFor;

  const leaveDeduction = Math.round(perDaySalary * unpaidLeaves * 100) / 100;
  const timesheetDeduction = Math.round(perDaySalary * missingTimesheets * 100) / 100;
  const missingPunchDeduction = Math.round(perDaySalary * missingPunches * 100) / 100;
  const sundayWorkEarnings = Math.round(perDaySalary * sundayWorkDays * 100) / 100;

  // Permission deduction logic: first 3 hours are free. Deduct for remaining hours.
  let permissionDeduction = 0;
  if (permissionHours > 3) {
    const excessHours = permissionHours - 3;
    const perHourSalary = perDaySalary / 8; // Assuming 8 working hours per day
    permissionDeduction = Math.round(excessHours * perHourSalary * 100) / 100;
  }

  const sundayDeductionAmount = Math.round(perDaySalary * sundayDeductions * 100) / 100;

  const salaryAfterAttendance = baseSalary - leaveDeduction - timesheetDeduction - missingPunchDeduction - permissionDeduction - sundayDeductionAmount - hourlyDeductionAmount + sundayWorkEarnings;

  const pfDeduction = Math.round((salaryAfterAttendance * pfRate) / 100 * 100) / 100;
  const esiDeduction =
    monthlySalary <= esiLimit
      ? Math.round((salaryAfterAttendance * esiRate) / 100 * 100) / 100
      : 0;

  const grossEarnings = salaryAfterAttendance + bonus;
  const taxableAmount = grossEarnings - pfDeduction - esiDeduction;
  const taxDeduction = Math.round((taxableAmount * taxRate) / 100 * 100) / 100;

  const totalDeductions =
    leaveDeduction + timesheetDeduction + missingPunchDeduction + permissionDeduction + hourlyDeductionAmount + pfDeduction + esiDeduction + taxDeduction + loanDeduction + advanceDeduction;

  const netSalary = Math.max(0, baseSalary - totalDeductions + bonus + sundayWorkEarnings);

  return {
    monthlySalary,
    leaveDeduction,
    timesheetDeduction,
    missingPunchDeduction,
    pfDeduction,
    esiDeduction,
    taxDeduction,
    loanDeduction,
    advanceDeduction,
    sundayWorkEarnings,
    bonus,
    grossEarnings,
    totalDeductions,
    netSalary: Math.round(netSalary * 100) / 100,
    permissionHours,
    permissionDeduction,
    sundayDeductionAmount,
    hourlyDeductionAmount
  };
}

export function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

export function getMonthName(month: number): string {
  return new Date(2000, month - 1, 1).toLocaleString('default', { month: 'long' });
}

export function getCurrentMonth(): { month: number; year: number } {
  const now = new Date();
  return { month: now.getMonth() + 1, year: now.getFullYear() };
}