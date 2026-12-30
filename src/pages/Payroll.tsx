import React, { useState, useEffect, useCallback } from 'react';
import ExcelJS from 'exceljs';
import { Calculator, Play, ChevronDown, ChevronUp, CheckCircle2, DollarSign, AlertTriangle, Trash2, Eye, Edit2, FileSpreadsheet, Info, X, RefreshCw, FileText, Download, Maximize2, Minimize2, ShieldCheck, Lock, Unlock } from 'lucide-react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { PreGenerationAnalysisModal } from '../components/PreGenerationAnalysisModal';
import { Payroll as PayrollType, PayrollItem, Employee } from '../types/index';
import { supabase } from '../lib/supabase';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import { calculateHourlyExcessDeduction, calculatePayroll, formatCurrency, getCurrentMonth, getMonthName } from '../lib/payrollCalculator';
import { getSalaryBreakdown } from '../lib/salaryBreakdown';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { Modal } from '../components/ui/Modal';
import { Badge } from '../components/ui/Badge';
import { TableSkeleton } from '../components/ui/Skeleton';
import { Select } from '../components/ui/Input';

interface PayrollItemWithEmployee extends PayrollItem {
  employee: Employee;
  leave_type?: string | null;
  leave_dates?: string[];
  total_leaves?: number;
  paid_leaves?: number;
  paid_by_balance_dates?: string[];
  unpaid_leave_details?: { date: string; days: number }[];
  leave_details?: { date: string; type: string; days: number; status: string }[];
  missing_dates?: string[];
  timesheet_duplicate_dates?: string[];
  timesheet_deductible_days?: number;
  attendance_dates?: string[];
  incomplete_punch_dates?: string[];
  incomplete_punch_times?: Record<string, string>;
  holiday_dates?: string[];
  sandwich_dates?: string[];
  sandwich_deduction_amount?: number;
  paid_balance_adjustment_applied?: boolean;
  paid_balance_previous_amount?: number;
  paid_balance_previous_advance_repayment?: number;
  paid_balance_previous_version?: number;
  paid_balance_recalculated_total?: number;
  paid_balance_overpayment?: number;
}

const getItemDaysForRate = (item: PayrollItemWithEmployee) => {
  const calculationDays = Number(item.calculation_days || 0);
  const workingDays = Number(item.working_days || 0);
  if (calculationDays > 0) return calculationDays;
  if (workingDays > 0) return workingDays;
  return 30;
};

const safeNumber = (value: any, fallback = 0) => {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : fallback;
};

type LiveBalanceAnalysisItem = {
  id: string;
  employee_id?: string;
  employee?: { id?: string };
  employee_name?: string;
  net_salary?: number | string;
  missing_timesheets?: number | string;
  timesheet_deductible_days?: number | string;
  timesheet_excluded_dates?: string[];
  timesheet_exception_type?: string | null;
  timesheet_exception_days?: number | string;
  timesheet_exception_note?: string | null;
  missing_punches?: number | string;
  missing_punch_exception_dates?: string[];
  missing_punch_exception_note?: string | null;
  sandwich_deducted_days?: number | string;
  permission_hours?: number | string;
  holiday_dates?: string[];
  paid_balance_adjustment_applied?: boolean;
  paid_balance_previous_version?: number | null;
  paid_balance_recalculated_total?: number | string | null;
  paid_balance_overpayment?: number | string | null;
};

// Given an employee's joining_date ('YYYY-MM-DD') and a payroll month/year,
// returns how many of that month's calendar days the employee was actually
// employed for. Returns the full calendarDays if they joined before this
// month (normal case), and a smaller number if they joined mid-month.
const getEligibleDaysForMonth = (
  joiningDate: string | null | undefined,
  month: number,
  year: number,
  calendarDays: number,
  relievingDate?: string | null | undefined
): number => {
  let startDay = 1;
  let endDay = calendarDays;

  if (joiningDate) {
    const parts = joiningDate.split('-').map(Number);
    if (parts.length === 3 && !parts.some(isNaN)) {
      const [jy, jm, jd] = parts;
      if (jy > year || (jy === year && jm > month)) return 0; // joins in a future month
      if (jy === year && jm === month) startDay = jd; // joined during this month
      // else: joined before this month — startDay stays 1
    }
  }

  if (relievingDate) {
    const parts = relievingDate.split('-').map(Number);
    if (parts.length === 3 && !parts.some(isNaN)) {
      const [ry, rm, rd] = parts;
      if (ry < year || (ry === year && rm < month)) return 0; // relieved before this month — no longer employed
      if (ry === year && rm === month) endDay = rd; // relieved during this month
      // else: relieved after this month — endDay stays calendarDays
    }
  }

  return Math.max(0, endDay - startDay + 1);
};

// Whether a payroll item belongs to an employee who joined mid-way through
// this specific payroll month (used to show a "New joiner" indicator).
const isMidMonthJoinerItem = (item: PayrollItemWithEmployee, month?: number, year?: number): boolean => {
  if (!month || !year) return false;
  const joiningDate = item.employee?.joining_date;
  if (!joiningDate) return false;
  const calendarDays = new Date(year, month, 0).getDate();
  const eligibleDays = getEligibleDaysForMonth(joiningDate, month, year, calendarDays, item.employee?.relieving_date);
  return eligibleDays < calendarDays;
};

// Whether a payroll item belongs to an employee who was relieved (last
// working day) part-way through this specific payroll month (used to show
// a "Relieved" indicator, mirroring isMidMonthJoinerItem above).
const isMidMonthLeaverItem = (item: PayrollItemWithEmployee, month?: number, year?: number): boolean => {
  if (!month || !year) return false;
  const relievingDate = item.employee?.relieving_date;
  if (!relievingDate) return false;
  const parts = relievingDate.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return false;
  const [ry, rm] = parts;
  return ry === year && rm === month;
};

// Returns the Sunday dates ('YYYY-MM-DD') that fall inside this employee's
// payable window for the month (from their joining date — or the 1st if they
// joined earlier — through month-end), skipping any that are also holidays
// (those are already reported separately in the Holidays card).
//
// These days ARE paid (they're part of the "DAYS" column total), but the
// backend's missing-timesheet loop always does `if (dt.getDay() === 0) continue;`
// before building the missing-dates list, so a Sunday can never show up as a
// "missing timesheet" day. This helper exists purely so the UI can say that
// explicitly instead of the user having to notice a gap in the date list.
const getAutoExcludedSundays = (
  item: PayrollItemWithEmployee,
  month?: number,
  year?: number,
  holidayDates: string[] = []
): string[] => {
  if (!month || !year) return [];
  const calendarDays = new Date(year, month, 0).getDate();
  const joiningDate = item.employee?.joining_date;
  const relievingDate = item.employee?.relieving_date;

  let startDay = 1;
  let endDay = calendarDays;
  if (joiningDate) {
    const parts = joiningDate.split('-').map(Number);
    if (parts.length === 3 && !parts.some(isNaN)) {
      const [jy, jm, jd] = parts;
      if (jy === year && jm === month) {
        startDay = jd; // joined mid-month — window starts on joining day
      } else if (jy > year || (jy === year && jm > month)) {
        return []; // joins in a future month — no window this month at all
      }
      // else: joined before this month — window is the full month (startDay stays 1)
    }
  }
  if (relievingDate) {
    const parts = relievingDate.split('-').map(Number);
    if (parts.length === 3 && !parts.some(isNaN)) {
      const [ry, rm, rd] = parts;
      if (ry === year && rm === month) {
        endDay = rd; // relieved mid-month — window ends on relieving day
      } else if (ry < year || (ry === year && rm < month)) {
        return []; // relieved before this month — no window this month at all
      }
      // else: relieved after this month — window runs to month-end (endDay stays calendarDays)
    }
  }

  const holidaySet = new Set(holidayDates);
  const sundays: string[] = [];
  for (let d = startDay; d <= endDay; d++) {
    const dt = new Date(year, month - 1, d);
    if (dt.getDay() !== 0) continue; // 0 = Sunday
    const dstr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (holidaySet.has(dstr)) continue; // already counted as a holiday, don't double-report
    sundays.push(dstr);
  }
  return sundays;
};

const getTimesheetExceptionDaysApplied = (item: PayrollItemWithEmployee) => {
  const type = (item as any).timesheet_exception_type;
  if (type === 'full') return safeNumber(item.missing_timesheets, 0);
  if (type === 'partial') return Math.min(safeNumber((item as any).timesheet_exception_days_applied ?? (item as any).timesheet_exception_days, 0), safeNumber(item.missing_timesheets, 0));
  return 0;
};

const getTimesheetPayableMissingDays = (item: PayrollItemWithEmployee) => {
  if (typeof item.timesheet_deductible_days === 'number') return item.timesheet_deductible_days;
  const missingDays = safeNumber(item.missing_timesheets, 0);
  return Math.max(0, missingDays - getTimesheetExceptionDaysApplied(item));
};

const getTimesheetDeduction = (item: PayrollItemWithEmployee) => {
  const payableDays = getTimesheetPayableMissingDays(item);
  const storedDeduction = safeNumber(item.timesheet_deduction, 0);

  // No payable missing days (either none were missing, or an exception waived
  // them all) — nothing should be deducted, regardless of stale stored values.
  if (payableDays === 0) {
    return 0;
  }

  if (storedDeduction > 0) {
    return storedDeduction;
  }

  const days = getItemDaysForRate(item);
  const perDaySalary = days > 0 ? safeNumber(item.monthly_salary, 0) / days : 0;
  return Math.round(perDaySalary * payableDays * 100) / 100;
};

const getMissingPunchDeduction = (item: PayrollItemWithEmployee) => {
  const missingPunches = safeNumber((item as any).missing_punches, 0);
  const storedDeduction = safeNumber((item as any).missing_punch_deduction, 0);

  if (missingPunches === 0) {
    return storedDeduction;
  }

  // Every missing-punch day was waived by an exception — nothing is payable,
  // so don't fall through to the per-day recalculation below.
  const exceptedCount = getMissingPunchExceptionDates(item).length;
  if (exceptedCount >= missingPunches) {
    return 0;
  }

  if (storedDeduction > 0) {
    return storedDeduction;
  }

  const days = getItemDaysForRate(item);
  const perDaySalary = days > 0 ? safeNumber(item.monthly_salary, 0) / days : 0;
  return Math.round(perDaySalary * missingPunches * 100) / 100;
};

const getMissingPunchExceptionDates = (item: PayrollItemWithEmployee): string[] => {
  return (item as any).missing_punch_exception_dates || [];
};

const getNetSalary = (item: PayrollItemWithEmployee, month?: number, year?: number) => {
  if (item.paid_balance_adjustment_applied) {
    return safeNumber(item.net_salary, 0);
  }

  const monthlySalary = safeNumber(item.monthly_salary, 0);
  const leaveDeduction = safeNumber(item.leave_deduction, 0);
  const tsDeduction = getTimesheetDeduction(item);
  const mpDeduction = getMissingPunchDeduction(item);
  const pfDeduction = safeNumber(item.pf_deduction, 0);
  const esiDeduction = safeNumber(item.esi_deduction, 0);
  const taxDeduction = safeNumber(item.tax_deduction, 0);
  const loanDeduction = safeNumber(item.loan_deduction, 0);
  const advanceDeduction = safeNumber(item.advance_deduction, 0);
  const permissionDeduction = safeNumber((item as any).permission_deduction, 0);
  const sandwichDeduction = safeNumber((item as any).sandwich_deduction_amount, 0);
  const hourlyDeduction = safeNumber((item as any).hourly_deduction, 0);
  const bonus = safeNumber(item.bonus, 0);
  const previousMonthBalance = safeNumber((item as any).previous_month_balance, 0);

  // Calculate correct base salary for pay (prorated for mid-month joiner / custom days)
  const calendarDays = (month && year) ? new Date(year, month, 0).getDate() : 30;
  const calculationDays = safeNumber(item.calculation_days, 0);
  const isCustom = item.calculation_type === 'custom';
  const isWorkingDays = item.calculation_type === 'working_days';

  let daysToCalculateFor = calendarDays;
  let daysForRate = calendarDays;

  if (isCustom && calculationDays > 0) {
    daysToCalculateFor = calculationDays;
  } else if (isWorkingDays) {
    const workingDaysCount = safeNumber(item.working_days, 26);
    daysForRate = workingDaysCount;
    daysToCalculateFor = workingDaysCount;
  }

  const perDaySalary = monthlySalary / daysForRate;
  const baseSalary = perDaySalary * daysToCalculateFor;

  const sundayEarnings = perDaySalary * safeNumber(item.sunday_work_days, 0);

  return Math.max(0, Math.round((baseSalary - leaveDeduction - tsDeduction - mpDeduction - pfDeduction - esiDeduction - taxDeduction - loanDeduction - advanceDeduction - permissionDeduction - sandwichDeduction - hourlyDeduction + bonus + previousMonthBalance + sundayEarnings) * 100) / 100);
};

export function Payroll() {
  const { showToast } = useToast();
  const { user } = useAuth();
  const [lockingPayrollId, setLockingPayrollId] = useState<string | null>(null);
  const [payrolls, setPayrolls] = useState<PayrollType[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedPayroll, setSelectedPayroll] = useState<PayrollType | null>(null);
  const [payrollItems, setPayrollItems] = useState<PayrollItemWithEmployee[]>([]);
  const [employeeReportItem, setEmployeeReportItem] = useState<PayrollItemWithEmployee | null>(null);
  const [loadingItems, setLoadingItems] = useState(false);
  // Tracks the most recently requested payroll id for loadPayrollItems, so a
  // slow/out-of-order response for a payroll the user has since navigated
  // away from can be detected and discarded instead of overwriting the screen.
  const latestPayrollItemsRequestIdRef = React.useRef<string | null>(null);
  // Same idea, for the separate "View analysis" modal (loadPayrollAnalysis).
  const latestAnalysisRequestIdRef = React.useRef<string | null>(null);
  const [analysisPayroll, setAnalysisPayroll] = useState<PayrollType | null>(null);
  const [analysisItems, setAnalysisItems] = useState<(PayrollItemWithEmployee & { leave_source?: string; timesheet_status?: string; timesheet_submitted_at?: string | null })[]>([]);
  const [missingDatesModal, setMissingDatesModal] = useState<{ name: string; dates: string[]; unapproved?: string[] } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [showPreGenModal, setShowPreGenModal] = useState(false);
  const [showPastAnalysisModal, setShowPastAnalysisModal] = useState(false);
  const [pastAnalysisPayroll, setPastAnalysisPayroll] = useState<PayrollType | null>(null);
  const [pastAnalysisEmpIds, setPastAnalysisEmpIds] = useState<string[]>([]);
  const [previewData] = useState<any>(null);
  const { month: currentMonth, year: currentYear } = getCurrentMonth();
  const [genMonth, setGenMonth] = useState(currentMonth);
  const [genYear, setGenYear] = useState(currentYear);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState('');
  const [editingItem, setEditingItem] = useState<(PayrollItemWithEmployee & { leave_source?: string; timesheet_status?: string; timesheet_submitted_at?: string | null }) | null>(null);
  const [sundayInput, setSundayInput] = useState('0');
  const [bonusInput, setBonusInput] = useState('0');
  const [previousMonthBalanceInput, setPreviousMonthBalanceInput] = useState('0');
  const [calculationType, setCalculationType] = useState<'monthly' | 'custom' | 'working_days'>('monthly');
  const [customDaysInput, setCustomDaysInput] = useState('30');
  const [showRegenReasonModal, setShowRegenReasonModal] = useState(false);
  const [showPaidBalanceChoiceModal, setShowPaidBalanceChoiceModal] = useState(false);
  const [pendingGenerateData, setPendingGenerateData] = useState<any>(null);
  const [regenReasonInput, setRegenReasonInput] = useState('');
  const [regenSubmitting, setRegenSubmitting] = useState(false);

  const countSundays = (month: number, year: number) => {
    let sundays = 0;
    const daysInMonth = new Date(year, month, 0).getDate();
    for (let day = 1; day <= daysInMonth; day++) {
      if (new Date(year, month - 1, day).getDay() === 0) {
        sundays++;
      }
    }
    return sundays;
  };

  const loadPayrolls = useCallback(async () => {
    setLoading(true);
    const { data } = await supabase.from('payrolls').select('*').order('year', { ascending: false }).order('month', { ascending: false });
    setPayrolls(data || []);
    setLoading(false);
  }, []);

  const loadEmployees = useCallback(async () => {
    const { data } = await supabase.from('employees').select('*').eq('status', 'active').order('name');
    const currentEmployees = (data || []) as Employee[];

    if (currentEmployees.length === 0) {
      await fetch('/api/employees/sync-timesheet', { method: 'POST' });
      const { data: syncedData } = await supabase.from('employees').select('*').eq('status', 'active').order('name');
      setEmployees((syncedData || []) as Employee[]);
      return;
    }

    setEmployees(currentEmployees);
  }, []);

  useEffect(() => {
    loadPayrolls();
    loadEmployees();
  }, [loadPayrolls, loadEmployees]);

  async function loadPayrollItems(payrollId: string) {
    // Guard against out-of-order responses: if the user toggles from one
    // payroll row to another before the first request finishes, whichever
    // fetch resolves LAST would otherwise win and silently overwrite the
    // screen with stale data for a payroll the user is no longer viewing.
    // Recording the most recently requested id and checking it again when
    // each response comes back means only the latest request is ever applied.
    latestPayrollItemsRequestIdRef.current = payrollId;
    setLoadingItems(true);
    try {
      const response = await fetch(`/api/payroll-items/analysis/${payrollId}`);
      if (!response.ok) {
        const message = await response.text();
        throw new Error(`Failed to load payroll details: ${response.status} ${message}`);
      }
      const data = (await response.json()) as PayrollItemWithEmployee[];

      // Stale response — a newer request has since been made for a different
      // payroll. Discard this result instead of overwriting current data.
      if (latestPayrollItemsRequestIdRef.current !== payrollId) return;

      setPayrollItems(data || []);

      const viewedPayroll = payrolls.find(payroll => payroll.id === payrollId);
      if (viewedPayroll && viewedPayroll.status !== 'paid' && !viewedPayroll.is_locked) {
        const correctTotal = (data || []).reduce((sum, item) => sum + safeNumber(item.net_salary, 0), 0);
        setPayrolls(prev => prev.map(p => p.id === payrollId ? { ...p, total_amount: correctTotal } : p));
        await supabase.from('payrolls').update({ total_amount: correctTotal }).eq('id', payrollId);
      }
    } catch (error) {
      console.error('Error loading payroll details:', error);
      if (latestPayrollItemsRequestIdRef.current === payrollId) {
        setPayrollItems([]);
      }
    }
    if (latestPayrollItemsRequestIdRef.current === payrollId) {
      setLoadingItems(false);
    }
  }

  async function loadPayrollAnalysis(payroll: PayrollType) {
    latestAnalysisRequestIdRef.current = payroll.id;
    setAnalysisPayroll(payroll);
    setAnalysisLoading(true);

    try {
      const response = await fetch(`/api/payroll-items/analysis/${payroll.id}`);
      if (!response.ok) {
        const message = await response.text();
        throw new Error(`Failed to load payroll analysis: ${response.status} ${message}`);
      }
      const data = await response.json();

      // Discard stale responses the same way loadPayrollItems does — if the
      // user opened a different payroll's analysis before this one returned,
      // this result no longer belongs on screen.
      if (latestAnalysisRequestIdRef.current !== payroll.id) return;

      setAnalysisItems((data as (PayrollItemWithEmployee & { leave_source?: string; timesheet_status?: string; timesheet_submitted_at?: string | null })[]) || []);
    } catch (error) {
      console.error('Error loading payroll analysis:', error);
      if (latestAnalysisRequestIdRef.current === payroll.id) {
        setAnalysisItems([]);
      }
    }

    if (latestAnalysisRequestIdRef.current === payroll.id) {
      setAnalysisLoading(false);
    }
  }

  async function updatePayrollItem() {
    if (!editingItem) return;
    if (payrolls.find(p => p.id === editingItem.payroll_id)?.is_locked) {
      showToast('error', 'This payroll is locked. Unlock it before editing.');
      return;
    }
    try {
      const response = await fetch(`/api/payroll-items/${editingItem.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // advance_deduction is NOT sent — it's auto-managed from Advance Management
          sunday_work_days: parseFloat(sundayInput) || 0,
          bonus: parseFloat(bonusInput) || 0,
          previous_month_balance: parseFloat(previousMonthBalanceInput) || 0
        })
      });

      if (!response.ok) throw new Error('Failed to update item');

      showToast('success', 'Payroll item updated successfully');
      setEditingItem(null);
      if (analysisPayroll) await loadPayrollAnalysis(analysisPayroll);
      await loadPayrolls();
    } catch (err) {
      showToast('error', 'Update failed');
    }
  }

  // Lock / unlock a generated payroll. While locked, its figures are frozen: the
  // server serves the snapshot taken at lock time and rejects every edit.
  async function togglePayrollLock(payroll: PayrollType) {
    const locking = !payroll.is_locked;
    const confirmed = window.confirm(
      locking
        ? `Lock payroll for ${getMonthName(payroll.month)} ${payroll.year} (V${payroll.version || 1})?\n\nIts values will be frozen exactly as they are now. Later changes to attendance, leaves, timesheets, holidays or settings will NOT change this payroll, and it can't be edited or deleted until you unlock it.`
        : `Unlock payroll for ${getMonthName(payroll.month)} ${payroll.year} (V${payroll.version || 1})?\n\nIts values will be calculated live again and it can be edited.`
    );
    if (!confirmed) return;

    setLockingPayrollId(payroll.id);
    try {
      const res = await fetch(`/api/payroll/${payroll.id}/${locking ? 'lock' : 'unlock'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(locking ? { locked_by: user?.email || null } : { unlocked_by: user?.email || null }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({} as any));
        throw new Error(d.error || `Failed to ${locking ? 'lock' : 'unlock'} payroll`);
      }
      showToast('success', locking ? 'Payroll locked — its values are now frozen' : 'Payroll unlocked');
      await loadPayrolls();
      // Reload whichever views are open so they show the frozen / live figures immediately.
      if (selectedPayroll?.id === payroll.id) await loadPayrollItems(payroll.id);
      if (analysisPayroll?.id === payroll.id) await loadPayrollAnalysis(payroll);
    } catch (err: any) {
      console.error(err);
      showToast('error', err?.message || 'Failed to change payroll lock');
    }
    setLockingPayrollId(null);
  }

  async function handleRefreshPayroll() {
    if (!analysisPayroll) return;
    if (payrolls.find(p => p.id === analysisPayroll.id)?.is_locked) {
      showToast('error', 'This payroll is locked. Unlock it before refreshing.');
      return;
    }
    setRefreshing(true);
    try {
      // 1. Fetch updated external data by calling the analysis route (which calculates everything live)
      const res = await fetch(`/api/payroll-items/analysis/${analysisPayroll.id}`);
      if (!res.ok) throw new Error('Failed to fetch updated analysis');
      const latestData: any[] = await res.json();

      // Fetch approved advances for the payroll month from Advance Management
      const { data: advancesData } = await supabase
        .from('advances')
        .select('employee_id, installment_amount, balance, status, repayment_type')
        .eq('status', 'Active')
        .gt('balance', 0)
        .or(`deduction_start_month.is.null,deduction_start_month.lte.${analysisPayroll.year}-${String(analysisPayroll.month).padStart(2, '0')}-01`);

      const advanceByEmp = new Map<string, number>();
      (advancesData || []).forEach((adv: any) => {
        const inst = parseFloat(adv.installment_amount || 0);
        const bal = parseFloat(adv.balance || 0);
        const deduction = (adv.repayment_type === 'One-time' || inst === 0) ? bal : Math.min(inst, bal);
        if (deduction > 0) {
          advanceByEmp.set(adv.employee_id, (advanceByEmp.get(adv.employee_id) || 0) + deduction);
        }
      });

      let failedUpdates = 0;
      // 2. Loop through all items and update them with the recalculated attendance/leave data
      await Promise.all(latestData.map(async (item) => {
        // Calculate leave deduction locally for patch since item.leave_deduction in analysis is the old stored one
        const monthlySalary = Number(item.monthly_salary) || 0;
        const calendarDays = new Date(Number(analysisPayroll.year), Number(analysisPayroll.month), 0).getDate();
        const rate = monthlySalary / (item.working_days || calendarDays);

        const recalculatedLeaveDed = Math.round(rate * Number(item.unpaid_leaves) * 100) / 100;

        const patchPayload = {
          unpaid_leaves: item.unpaid_leaves,
          leave_deduction: recalculatedLeaveDed,
          missing_timesheets: item.missing_timesheets,
          timesheet_deduction: item.timesheet_deduction,
          missing_punches: item.missing_punches || 0,
          missing_punch_deduction: item.missing_punch_deduction || 0,
          timesheet_excluded_dates: item.timesheet_excluded_dates,
          holiday_dates: item.holiday_dates,
          advance_deduction: advanceByEmp.get(item.employee_id) || 0,
          permission_hours: item.permission_hours,
          permission_deduction: item.permission_deduction,
          hourly_short_hours: item.hourly_short_hours || 0,
          hourly_deduction: item.hourly_deduction || 0,
        };

        const patchRes = await fetch(`/api/payroll-items/${item.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patchPayload)
        });
        if (!patchRes.ok) failedUpdates += 1;
      }));

      if (failedUpdates > 0) {
        showToast('error', `${failedUpdates} employee(s) could not be refreshed. Please try again.`);
      } else {
        showToast('success', 'Payroll external data refreshed successfully');
      }
      await loadPayrolls();
      await loadPayrollAnalysis(analysisPayroll);
      // Payslips read the same payroll items, so also reload the open item list / salary
      // slip view - otherwise it keeps showing the pre-refresh numbers.
      if (selectedPayroll?.id === analysisPayroll.id) await loadPayrollItems(analysisPayroll.id);
    } catch (error) {
      console.error(error);
      showToast('error', 'Failed to refresh payroll data');
    }
    setRefreshing(false);
  }

  async function generatePayroll(dataOverride?: any, regenReason?: string, balanceMode: 'full' | 'balance' = 'full') {
    const dataToUse = dataOverride || previewData;
    if (!dataToUse) return;

    let generatedPayrollId: string | null = null;
    try {
      // Version = how many payrolls already exist for this month/year, plus this new one.
      // First generation for a month is V1; every regeneration after that increments.
      const existingForPeriod = payrolls.filter(p => p.month === genMonth && p.year === genYear);
      const version = existingForPeriod.length + 1;

      const { data: settingsData } = await supabase.from('settings').select('*');
      const settings = Object.fromEntries((settingsData || []).map(s => [s.key, s.value || '']));
      const pfRate = parseFloat(settings.pf_rate || '12');
      const esiRate = parseFloat(settings.esi_rate || '0.75');
      const esiLimit = parseFloat(settings.esi_limit || '21000');
      const taxRate = parseFloat(settings.tax_rate || '10');
      const workingDays = parseInt(settings.working_days || '26');

      const { data: advancesData } = await supabase
        .from('advances')
        .select('employee_id, installment_amount, balance, status, repayment_type')
        .eq('status', 'Active')
        .gt('balance', 0)
        .or(`deduction_start_month.is.null,deduction_start_month.lte.${genYear}-${String(genMonth).padStart(2, '0')}-01`);

      const advanceByEmp = new Map<string, number>();
      (advancesData || []).forEach((adv: any) => {
        const inst = parseFloat(adv.installment_amount || 0);
        const bal = parseFloat(adv.balance || 0);
        const deduction = (adv.repayment_type === 'One-time' || inst === 0) ? bal : Math.min(inst, bal);
        if (deduction > 0) {
          advanceByEmp.set(adv.employee_id, (advanceByEmp.get(adv.employee_id) || 0) + deduction);
        }
      });

      const previousPaidByEmployee = new Map<string, {
        amount: number;
        advanceRepayment: number;
        payrollId: string;
        version: number;
      }>();
      if (balanceMode === 'balance') {
        const { data: paidPayrolls, error: paidPayrollsError } = await supabase
          .from('payrolls')
          .select('id, version')
          .eq('month', genMonth)
          .eq('year', genYear)
          .eq('status', 'paid');
        if (paidPayrollsError) throw paidPayrollsError;

        const paidVersionByPayrollId = new Map(
          (paidPayrolls || []).map(payroll => [payroll.id, Number(payroll.version) || 1])
        );
        const paidPayrollIds = Array.from(paidVersionByPayrollId.keys());
        if (paidPayrollIds.length > 0) {
          const [{ data: paidItems, error: paidItemsError }, { data: paidAmounts, error: paidAmountsError }] = await Promise.all([
            supabase.from('payroll_items').select('id, payroll_id, employee_id, net_salary, advance_deduction').in('payroll_id', paidPayrollIds),
            supabase.from('payroll_paid_amounts').select('payroll_item_id, paid_amount, advance_repayment_amount').in('payroll_id', paidPayrollIds),
          ]);
          if (paidItemsError) throw paidItemsError;
          if (paidAmountsError) throw paidAmountsError;

          const paidAmountByItemId = new Map(
            (paidAmounts || []).map(payment => [payment.payroll_item_id, {
              amount: safeNumber(payment.paid_amount),
              advanceRepayment: payment.advance_repayment_amount === null || payment.advance_repayment_amount === undefined
                ? null
                : safeNumber(payment.advance_repayment_amount),
            }])
          );
          (paidItems || []).forEach(item => {
            const version = paidVersionByPayrollId.get(item.payroll_id) || 1;
            const current = previousPaidByEmployee.get(item.employee_id);
            if (current && current.version >= version) return;
            const paidRecord = paidAmountByItemId.get(item.id);
            previousPaidByEmployee.set(item.employee_id, {
              amount: paidRecord
                ? paidRecord.amount
                : Math.max(0, safeNumber(item.net_salary)),
              advanceRepayment: paidRecord?.advanceRepayment ?? Math.max(0, safeNumber(item.advance_deduction)),
              payrollId: item.payroll_id,
              version,
            });
          });
        }
      }

      const balanceAnalysisByEmployee = new Map<string, LiveBalanceAnalysisItem>();
      if (balanceMode === 'balance' && previousPaidByEmployee.size > 0) {
        const latestPaidPayrollIds = Array.from(new Set(
          Array.from(previousPaidByEmployee.values()).map(paid => paid.payrollId)
        ));
        const latestPaidAnalyses = await Promise.all(latestPaidPayrollIds.map(async payrollId => {
          const response = await fetch(`/api/payroll-items/analysis/${payrollId}?for_balance=true`);
          if (!response.ok) {
            throw new Error(`Could not load live attendance and timesheet analysis for paid payroll ${payrollId}`);
          }
          return {
            payrollId,
            items: await response.json() as LiveBalanceAnalysisItem[],
          };
        }));

        latestPaidAnalyses.forEach(({ payrollId, items }) => {
          items.forEach(item => {
            const employeeId = item.employee_id || item.employee?.id;
            if (employeeId && previousPaidByEmployee.get(employeeId)?.payrollId === payrollId) {
              balanceAnalysisByEmployee.set(employeeId, item);
            }
          });
        });
      }

      const calendarDays = new Date(genYear, genMonth, 0).getDate();

      let totalAmount = 0;
      const items = [];
      const balanceAdjustments: {
        employee_id: string;
        previous_paid_amount: number;
        previous_paid_advance_repayment: number;
        previous_paid_payroll_id: string | null;
        previous_paid_version: number | null;
        recalculated_net_salary: number;
        balance_payable: number;
        overpayment_amount: number;
        created_by: string | null;
      }[] = [];

      // We already created the payroll row first so we can attach items to it
      const { data: newPayroll } = await supabase
        .from('payrolls')
        .insert({
          month: genMonth,
          year: genYear,
          status: 'completed',
          employee_count: dataToUse.employees.length,
          total_amount: 0,
          generated_at: new Date().toISOString(),
          version,
          regeneration_reason: regenReason || null,
          balance_adjustment_mode: balanceMode,
        })
        .select()
        .single();

      if (!newPayroll) throw new Error('Failed to create payroll');
      generatedPayrollId = newPayroll.id;

      for (const emp of dataToUse.employees) {
        const monthlySalary = emp.ctc / 12;
        const salaryBreakdown = getSalaryBreakdown(monthlySalary);
        let effectiveWorkingDays = workingDays;
        if (calculationType === 'working_days') {
          const totalDays = new Date(genYear, genMonth, 0).getDate();
          const sundays = countSundays(genMonth, genYear);
          effectiveWorkingDays = totalDays - sundays;
        }

        const advanceDeduction = advanceByEmp.get(emp.id) || 0;

        // Mid-month joiner/leaver handling: if this employee's joining_date
        // and/or relieving_date falls within the payroll month, prorate their
        // base salary to only the days they were actually employed (joining
        // date → relieving date, or month end if not relieved), and make sure
        // attendance/leave/timesheet checks (done upstream, in the preview
        // data) only counted days within that window.
        const eligibleDays = getEligibleDaysForMonth(emp.joining_date, genMonth, genYear, calendarDays, emp.relieving_date);
        const isMidMonthJoiner = eligibleDays < calendarDays;

        const totalUnpaid = emp.summary.unpaidDays || 0;
        const punchMissing = emp.summary.punchMissing || 0;
        // A "sandwich" Sunday whose Saturday or Monday is an LMS leave day (e.g. PL/SL with no
        // balance left) is NOT picked up by the punch-based sandwich rule on the Payroll page
        // (that rule deliberately skips any Sunday next to an approved leave day), so its
        // deduction would be lost. Bill those Sundays through the leave deduction instead — the
        // same way an unpaid PL/SL-sandwich Sunday is already billed. Sundays sandwiched between
        // plain missing-punch days are untouched and still handled by the Payroll page's live rule.
        const leaveLinkedSandwichSundays = (emp.days || []).reduce((count: number, day: any, i: number, all: any[]) => {
          if (!day?.sunday_sandwich || i === 0 || i >= all.length - 1) return count;
          const hasLeave = (d: any) => !!d && d.leave_type && d.leave_type !== '-';
          return (hasLeave(all[i - 1]) || hasLeave(all[i + 1])) ? count + 1 : count;
        }, 0);
        const sundayDeductions = Math.max(0, (emp.summary.sundayDeductions || 0) - leaveLinkedSandwichSundays);
        const lessThan9 = emp.summary.lessThan9 || 0;

        const nonLeaveDeductions = punchMissing + sundayDeductions + lessThan9;
        const unpaidLeaves = Math.max(0, totalUnpaid - nonLeaveDeductions);

        const missingTimesheets = 0;

        // Less-than-9-hour days are charged proportionally by the hourly
        // deduction below, not again as a full missing-punch day.
        const effectiveMissingPunches = punchMissing;

        // Daily biometric hours short of 9h/day, net of approved LMS permission / monthly 3h allowance.
        // Deducted proportionally by the hour (not as a full missing day).
        const hourlyDeductionBreakdown = calculateHourlyExcessDeduction(
          emp.summary.deductibleShortfallHours || 0,
          monthlySalary / calendarDays
        );
        const hourlyDeductionAmount = hourlyDeductionBreakdown.totalDeduction;

        const calc = calculatePayroll({
          monthlySalary,
          workingDays: effectiveWorkingDays,
          calendarDays,
          unpaidLeaves,
          missingTimesheets,
          missingPunches: effectiveMissingPunches,
          bonus: 0,
          pfRate,
          esiRate,
          esiLimit,
          taxRate,
          loanDeduction: 0,
          advanceDeduction,
          sundayWorkDays: 0,
          // A mid-month joiner always gets prorated by actual calendar days
          // (joining date → month end), regardless of the batch's chosen
          // calculation mode — the same approach as a manual "custom days" run.
          calculationType: isMidMonthJoiner ? 'custom' : calculationType,
          customDays: isMidMonthJoiner
            ? eligibleDays
            : (calculationType === 'custom' ? parseFloat(customDaysInput) || 0 : 0),
          sundayDeductions,
          hourlyDeductionAmount
        });

        const previousPaidVersion = previousPaidByEmployee.get(emp.id);
        const balanceAnalysis = balanceMode === 'balance'
          ? balanceAnalysisByEmployee.get(emp.id)
          : null;
        if (previousPaidVersion && !balanceAnalysis) {
          throw new Error(`Could not load live attendance and timesheet analysis for ${emp.name}. Please retry balance payroll generation.`);
        }

        const previousPaidAmount = previousPaidVersion?.amount || 0;
        const previousAdvanceRepayment = previousPaidVersion?.advanceRepayment || 0;
        const previouslySettledAmount = previousPaidAmount + previousAdvanceRepayment;

        const balanceMissingTimesheets = balanceAnalysis
          ? safeNumber(balanceAnalysis.timesheet_deductible_days, safeNumber(balanceAnalysis.missing_timesheets))
          : 0;
        const balanceMissingPunches = balanceAnalysis
          ? Math.max(
              0,
              safeNumber(balanceAnalysis.missing_punches) -
                (Array.isArray(balanceAnalysis.missing_punch_exception_dates)
                  ? balanceAnalysis.missing_punch_exception_dates.length
                  : 0)
            )
          : effectiveMissingPunches;
        const balanceSundayDeductions = balanceAnalysis
          ? Math.max(sundayDeductions, safeNumber(balanceAnalysis.sandwich_deducted_days))
          : sundayDeductions;
        const balanceCalc = balanceAnalysis
          ? calculatePayroll({
              monthlySalary,
              workingDays: effectiveWorkingDays,
              calendarDays,
              unpaidLeaves,
              missingTimesheets: balanceMissingTimesheets,
              missingPunches: balanceMissingPunches,
              bonus: 0,
              pfRate,
              esiRate,
              esiLimit,
              taxRate,
              loanDeduction: 0,
              advanceDeduction,
              sundayWorkDays: 0,
              calculationType: isMidMonthJoiner ? 'custom' : calculationType,
              customDays: isMidMonthJoiner
                ? eligibleDays
                : (calculationType === 'custom' ? parseFloat(customDaysInput) || 0 : 0),
              sundayDeductions: balanceSundayDeductions,
              hourlyDeductionAmount,
            })
          : calc;
        const balanceRecalculatedNetSalary = balanceAnalysis
          ? Math.max(0, Math.round((balanceCalc.netSalary - balanceCalc.sundayDeductionAmount) * 100) / 100)
          : balanceCalc.netSalary;
        const balancePayable = Math.max(0, Math.round((balanceRecalculatedNetSalary - previouslySettledAmount) * 100) / 100);
        const overpaymentAmount = Math.max(0, Math.round((previouslySettledAmount - balanceRecalculatedNetSalary) * 100) / 100);
        const netSalary = balanceMode === 'balance' ? balancePayable : calc.netSalary;
        totalAmount += netSalary;
        if (balanceMode === 'balance') {
          balanceAdjustments.push({
            employee_id: emp.id,
            previous_paid_amount: previousPaidAmount,
            previous_paid_advance_repayment: previousAdvanceRepayment,
            previous_paid_payroll_id: previousPaidVersion?.payrollId || null,
            previous_paid_version: previousPaidVersion?.version || null,
            recalculated_net_salary: balanceRecalculatedNetSalary,
            balance_payable: balancePayable,
            overpayment_amount: overpaymentAmount,
            created_by: user?.email || null,
          });
        }
        items.push({
          payroll_id: newPayroll.id,
          employee_id: emp.id,
          monthly_salary: calc.monthlySalary,
          hra: salaryBreakdown.hra,
          conveyance: salaryBreakdown.conveyance,
          medical: salaryBreakdown.medical,
          leave_deduction: balanceAnalysis ? balanceCalc.leaveDeduction : calc.leaveDeduction,
          timesheet_deduction: balanceAnalysis ? balanceCalc.timesheetDeduction : calc.timesheetDeduction,
          missing_punches: balanceAnalysis ? balanceMissingPunches : effectiveMissingPunches,
          missing_punch_deduction: balanceAnalysis ? balanceCalc.missingPunchDeduction : calc.missingPunchDeduction,
          pf_deduction: balanceAnalysis ? balanceCalc.pfDeduction : calc.pfDeduction,
          esi_deduction: balanceAnalysis ? balanceCalc.esiDeduction : calc.esiDeduction,
          tax_deduction: balanceAnalysis ? balanceCalc.taxDeduction : calc.taxDeduction,
          loan_deduction: balanceAnalysis ? balanceCalc.loanDeduction : calc.loanDeduction,
          advance_deduction: balanceAnalysis ? balanceCalc.advanceDeduction : calc.advanceDeduction,
          sunday_work_days: 0,
          bonus: balanceAnalysis ? balanceCalc.bonus : calc.bonus,
          net_salary: netSalary,
          unpaid_leaves: unpaidLeaves,
          missing_timesheets: balanceAnalysis
            ? safeNumber(balanceAnalysis.missing_timesheets, balanceMissingTimesheets)
            : missingTimesheets,
          holiday_count: 0,
          pa_sla_consumed: emp.summary.paSlaConsumed || 0,
          timesheet_excluded_dates: balanceAnalysis ? balanceAnalysis.timesheet_excluded_dates || [] : [],
          holiday_dates: balanceAnalysis ? balanceAnalysis.holiday_dates || [] : [],
          working_days: isMidMonthJoiner ? eligibleDays : (calculationType === 'working_days' ? effectiveWorkingDays : calendarDays),
          calculation_type: isMidMonthJoiner ? 'custom' : calculationType,
          calculation_days: isMidMonthJoiner
            ? eligibleDays
            : (calculationType === 'custom' ? parseFloat(customDaysInput) || 0 : (calculationType === 'working_days' ? effectiveWorkingDays : calendarDays)),
          permission_hours: balanceAnalysis ? safeNumber(balanceAnalysis.permission_hours) : emp.summary.approvedPermissionHours || 0,
          permission_deduction: balanceAnalysis ? balanceCalc.permissionDeduction : calc.permissionDeduction,
          hourly_short_hours: emp.summary.deductibleShortfallHours || 0,
          hourly_deduction: balanceAnalysis ? balanceCalc.hourlyDeductionAmount : calc.hourlyDeductionAmount,
          hourly_deduction_breakdown: hourlyDeductionBreakdown,
          ...(balanceAnalysis ? {
            timesheet_exception_type: balanceAnalysis.timesheet_exception_type || 'none',
            timesheet_exception_days: safeNumber(balanceAnalysis.timesheet_exception_days),
            timesheet_exception_note: balanceAnalysis.timesheet_exception_note || null,
            missing_punch_exception_dates: balanceAnalysis.missing_punch_exception_dates || [],
            missing_punch_exception_note: balanceAnalysis.missing_punch_exception_note || null,
          } : {}),
        });
      }

      const { data: insertedItems, error: insertItemError } = await supabase
        .from('payroll_items')
        .insert(items)
        .select('id, employee_id');

      if (insertItemError || !insertedItems) {
        throw new Error(insertItemError?.message || 'Failed to create payroll items');
      }

      if (balanceMode === 'balance') {
        const adjustments = insertedItems.map(item => {
          const adjustment = balanceAdjustments.find(row => row.employee_id === item.employee_id);
          if (!adjustment) throw new Error(`Missing balance adjustment for employee ${item.employee_id}`);
          return {
            payroll_id: newPayroll.id,
            payroll_item_id: item.id,
            ...adjustment,
          };
        });
        const { error: adjustmentError } = await supabase.from('payroll_balance_adjustments').insert(adjustments);
        if (adjustmentError) throw adjustmentError;
      }

      await supabase.from('payrolls').update({ total_amount: totalAmount }).eq('id', newPayroll.id);

      const payslips = insertedItems.map(item => ({
        payroll_id: newPayroll.id,
        employee_id: item.employee_id,
        payroll_item_id: item.id,
        status: 'generated',
      }));

      await supabase.from('payslips').insert(payslips);

      const { error: auditError } = await supabase.from('audit_logs').insert({
        action: 'GENERATE_PAYROLL',
        entity: 'payrolls',
        entity_id: newPayroll.id,
        details: { month: genMonth, year: genYear, employee_count: dataToUse.employees.length, total_amount: totalAmount, version, regeneration_reason: regenReason || null, balance_mode: balanceMode },
      });
      if (auditError) console.error('Payroll generated but audit log could not be saved:', auditError);

      showToast('success', `Payroll for ${getMonthName(genMonth)} ${genYear} (V${version}) generated successfully${balanceMode === 'balance' ? ' with paid-balance adjustment' : ''}`);
    } catch (err) {
      console.error(err);
      if (generatedPayrollId) {
        const { error: cleanupError } = await supabase.from('payrolls').delete().eq('id', generatedPayrollId);
        if (cleanupError) console.error('Could not remove incomplete payroll after generation failed:', cleanupError);
      }
      const message = err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
        ? err.message
        : 'Failed to generate payroll';
      showToast('error', message);
    }

    setShowPreGenModal(false);
    setShowConfigModal(false);
    await loadPayrolls();
  }

  // Called when the user confirms in the Preview & Validate modal.
  // If payroll(s) already exist for this month/year, we don't generate right
  // away — we ask for a reason first, then generate as the next version (V2, V3, ...).
  function handleConfirmGenerate(dataOverride: any) {
    const existingForPeriod = payrolls.filter(p => p.month === genMonth && p.year === genYear);
    if (existingForPeriod.length > 0) {
      setPendingGenerateData(dataOverride);
      setShowPreGenModal(false);
      setShowRegenReasonModal(true);
      return;
    }
    generatePayroll(dataOverride);
  }

  async function submitRegenReasonAndGenerate() {
    if (!regenReasonInput.trim() || !pendingGenerateData) return;
    setRegenSubmitting(true);
    const hasPaidVersion = payrolls.some(p => p.month === genMonth && p.year === genYear && p.status === 'paid');
    if (hasPaidVersion) {
      setRegenSubmitting(false);
      setShowRegenReasonModal(false);
      setShowPaidBalanceChoiceModal(true);
      return;
    }
    await generatePayroll(pendingGenerateData, regenReasonInput.trim());
    setRegenSubmitting(false);
    setShowRegenReasonModal(false);
    setPendingGenerateData(null);
    setRegenReasonInput('');
  }

  async function submitPaidBalanceChoice(balanceMode: 'full' | 'balance') {
    if (!pendingGenerateData || !regenReasonInput.trim()) return;
    setRegenSubmitting(true);
    await generatePayroll(pendingGenerateData, regenReasonInput.trim(), balanceMode);
    setRegenSubmitting(false);
    setShowPaidBalanceChoiceModal(false);
    setPendingGenerateData(null);
    setRegenReasonInput('');
  }

  async function markAsPaid(payroll: PayrollType) {
    try {
      if (payroll.balance_adjustment_mode === 'balance') {
        const analysisResponse = await fetch(`/api/payroll-items/analysis/${payroll.id}?for_balance=true`);
        if (!analysisResponse.ok) {
          throw new Error('Could not verify the live paid-balance calculation. Payroll was not marked Paid.');
        }
        const latestItems = await analysisResponse.json() as LiveBalanceAnalysisItem[];
        const { data: storedAdjustments, error: adjustmentsError } = await supabase
          .from('payroll_balance_adjustments')
          .select('payroll_item_id, recalculated_net_salary, balance_payable, overpayment_amount')
          .eq('payroll_id', payroll.id);
        if (adjustmentsError) throw adjustmentsError;

        const adjustmentByItemId = new Map(
          (storedAdjustments || []).map(adjustment => [adjustment.payroll_item_id, adjustment])
        );
        for (const item of latestItems) {
          if (!item.paid_balance_adjustment_applied || item.paid_balance_previous_version == null) continue;
          const stored = adjustmentByItemId.get(item.id);
          if (!stored) {
            throw new Error(`Missing paid-balance audit for ${item.employee_name || 'an employee'}. Payroll was not marked Paid.`);
          }

          const liveRecalculated = safeNumber(item.paid_balance_recalculated_total);
          const liveBalance = safeNumber(item.net_salary);
          const liveOverpayment = safeNumber(item.paid_balance_overpayment);
          const valuesChanged =
            Math.abs(liveRecalculated - safeNumber(stored.recalculated_net_salary)) > 0.01 ||
            Math.abs(liveBalance - safeNumber(stored.balance_payable)) > 0.01 ||
            Math.abs(liveOverpayment - safeNumber(stored.overpayment_amount)) > 0.01;
          if (valuesChanged) {
            showToast(
              'error',
              `Live balance for ${item.employee_name || 'an employee'} differs from the saved version. Generate a new balance version before marking this payroll Paid.`
            );
            return;
          }
        }
      }

      const { error: markPaidError } = await supabase.rpc('mark_payroll_as_paid', {
        p_payroll_id: payroll.id,
        p_paid_by: user?.email || null,
      });
      if (markPaidError) throw markPaidError;

      const { data: items } = await supabase
        .from('payroll_items')
        .select('employee_id, advance_deduction, pa_sla_consumed')
        .eq('payroll_id', payroll.id);

      if (items && items.length > 0) {
        for (const item of items) {
          if (item.advance_deduction && item.advance_deduction > 0) {
            const { data: activeAdvances } = await supabase
              .from('advances')
              .select('*')
              .eq('employee_id', item.employee_id)
              .eq('status', 'Active')
              .gt('balance', 0)
              .or(`deduction_start_month.is.null,deduction_start_month.lte.${payroll.year}-${String(payroll.month).padStart(2, '0')}-01`)
              .order('created_at', { ascending: true });

            if (activeAdvances && activeAdvances.length > 0) {
              let remainingDeduction = item.advance_deduction;
              for (const adv of activeAdvances) {
                if (remainingDeduction <= 0) break;
                const deductionToApply = Math.min(adv.balance, remainingDeduction);
                const newBalance = Math.max(0, adv.balance - deductionToApply);
                const newStatus = newBalance <= 0 ? 'Closed' : 'Active';
                await supabase.from('advances').update({ balance: newBalance, status: newStatus }).eq('id', adv.id);
                remainingDeduction -= deductionToApply;
              }
            }
          }
          if (item.pa_sla_consumed && item.pa_sla_consumed > 0) {
            const { data: empData } = await supabase
              .from('employees')
              .select('pa_sla_balance')
              .eq('id', item.employee_id)
              .single();
            if (empData) {
              const currentBalance = Number(empData.pa_sla_balance) || 0;
              const newBalance = Math.max(0, currentBalance - item.pa_sla_consumed);
              await supabase.from('employees').update({ pa_sla_balance: newBalance }).eq('id', item.employee_id);
            }
          }
        }
      }
      showToast('success', `Payroll marked as paid, advance & leave balances updated`);
    } catch (err) {
      console.error('Error marking payroll as paid:', err);
      const message = err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
        ? err.message
        : 'Failed to mark payroll as paid or update related balances';
      showToast('error', message);
    }
    await loadPayrolls();
  }

  async function deletePayroll(payroll: PayrollType) {
    if (payroll.is_locked) {
      showToast('error', 'This payroll is locked. Unlock it before deleting.');
      return;
    }
    const { data: paidAmountRows, error: paidAmountError } = await supabase
      .from('payroll_paid_amounts')
      .select('id')
      .eq('payroll_id', payroll.id)
      .limit(1);
    if (paidAmountError) {
      showToast('error', `Could not verify payment history: ${paidAmountError.message}`);
      return;
    }
    if (paidAmountRows && paidAmountRows.length > 0) {
      showToast('error', 'This payroll has an audited payment record and cannot be deleted.');
      return;
    }
    const confirmed = window.confirm(`Delete payroll for ${getMonthName(payroll.month)} ${payroll.year}? This will remove associated payroll items and payslips.`);
    if (!confirmed) return;

    if (payroll.status === 'paid') {
      const { data: items } = await supabase
        .from('payroll_items')
        .select('employee_id, pa_sla_consumed')
        .eq('payroll_id', payroll.id)
        .gt('pa_sla_consumed', 0);

      if (items && items.length > 0) {
        for (const item of items) {
          const { data: empData } = await supabase
            .from('employees')
            .select('pa_sla_balance')
            .eq('id', item.employee_id)
            .single();
          if (empData) {
            const currentBalance = Number(empData.pa_sla_balance) || 0;
            const newBalance = currentBalance + item.pa_sla_consumed;
            await supabase.from('employees').update({ pa_sla_balance: newBalance }).eq('id', item.employee_id);
          }
        }
      }
    }

    await supabase.from('payslips').delete().eq('payroll_id', payroll.id);
    await supabase.from('payroll_items').delete().eq('payroll_id', payroll.id);
    const { error } = await supabase.from('payrolls').delete().eq('id', payroll.id);

    if (error) {
      showToast('error', 'Failed to delete payroll');
      return;
    }

    if (selectedPayroll?.id === payroll.id) {
      setSelectedPayroll(null);
    }

    showToast('success', 'Payroll deleted');
    await loadPayrolls();
  }

  async function downloadPayrollExcel(payroll: PayrollType) {
    try {
      const response = await fetch(`/api/payroll-items/analysis/${payroll.id}`);
      if (!response.ok) throw new Error('Failed to fetch payroll items');
      const items = await response.json();

      const headers = [
        'Employee Name',
        'Employee Code',
        'CTC',
        'Monthly Salary',
        'Leave Taken (days)',
        'Leave Deduction',
        'Missing Timesheets (days)',
        'Timesheet Deduction',
        'Missing Punches (days)',
        'Missing Punch Deduction',
        'Sandwich Days',
        'Sandwich Deduction',
        'Permission Hours',
        'Permission Deduction',
        'Hourly Short Hours',
        'Hourly Deduction',
        'Holidays',
        'Advance Deduction',
        'Sunday/OD Work (days)',
        'PF Deduction',
        'ESI Deduction',
        'Tax Deduction',
        'Bonus',
        'Previous Month Balance',
        'Net Salary'
      ];

      const rows = items.map((item: any) => [
        item.employee?.name || '',
        item.employee?.employee_code || '',
        (item.employee?.ctc || 0),
        (item.monthly_salary || 0),
        (item.unpaid_leaves || 0),
        (item.leave_deduction || 0),
        (item.missing_timesheets || 0),
        (item.timesheet_deduction || 0),
        (item.missing_punches || 0),
        (item.missing_punch_deduction || 0),
        (item.sandwich_deducted_days || 0),
        (item.sandwich_deduction_amount || 0),
        (item.permission_hours || 0),
        (item.permission_deduction || 0),
        (item.hourly_short_hours || 0),
        (item.hourly_deduction || 0),
        (item.holiday_count || 0),
        (item.advance_deduction || 0),
        (item.sunday_work_days || 0),
        (item.pf_deduction || 0),
        (item.esi_deduction || 0),
        (item.tax_deduction || 0),
        (item.bonus || 0),
        (item.previous_month_balance || 0),
        (item.net_salary || 0)
      ] as any[]);

      // ---- Build a real, color-shaded .xlsx (not a plain CSV) ----
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'Payroll System';
      workbook.created = new Date();

      const sheet = workbook.addWorksheet(`Payroll ${getMonthName(payroll.month)} ${payroll.year}`, {
        views: [{ state: 'frozen', xSplit: 2, ySplit: 3 }], // freeze employee name/code + header rows
        pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1 }
      });

      const COL_COUNT = headers.length;

      // ---- Colors ----
      const TITLE_FILL = 'FF0F2A44';      // near-black navy — title banner
      const TITLE_FONT = 'FFFFFFFF';
      const HEADER_FILL = 'FF1E3A5F';     // dark navy
      const HEADER_FONT = 'FFFFFFFF';     // white
      const BAND_FILL = 'FFF3F6FA';       // very light blue-gray (alternating rows)
      const BASE_PAY_FILL = 'FFE8F1FB';   // light blue — base/monthly salary reference
      const DEDUCTION_FILL = 'FFFBE3E1';  // light red/pink — any deduction > 0
      const DEDUCTION_FONT = 'FFB3261E';  // dark red text for deduction values
      const CREDIT_FILL = 'FFE6F4EA';     // light green — bonus / carry-forward when > 0
      const NET_FILL = 'FFDCEFE0';        // medium-light green — Net Salary column (final result)
      const NET_FONT = 'FF1E7C3A';        // dark green text
      const HOLD_FILL = 'FFFFF1D6';       // amber — payslip on hold
      const HOLD_FONT = 'FF8A5A00';
      const TOTAL_FILL = 'FF1E3A5F';      // dark navy — totals row
      const TOTAL_FONT = 'FFFFFFFF';
      const GRID_COLOR = 'FFD9DEE4';      // light gray grid lines
      const OUTER_COLOR = 'FF0F2A44';     // strong dark border for the outer table frame

      const gridBorder = {
        top: { style: 'thin' as const, color: { argb: GRID_COLOR } },
        left: { style: 'thin' as const, color: { argb: GRID_COLOR } },
        bottom: { style: 'thin' as const, color: { argb: GRID_COLOR } },
        right: { style: 'thin' as const, color: { argb: GRID_COLOR } },
      };

      // ---- Row 1: Title banner (merged across all columns) ----
      sheet.mergeCells(1, 1, 1, COL_COUNT);
      const titleCell = sheet.getCell(1, 1);
      titleCell.value = `Payroll Report — ${getMonthName(payroll.month)} ${payroll.year}`;
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TITLE_FILL } };
      titleCell.font = { bold: true, size: 14, color: { argb: TITLE_FONT } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
      sheet.getRow(1).height = 30;

      // ---- Row 2: Color legend (merged across all columns) ----
      sheet.mergeCells(2, 1, 2, COL_COUNT);
      const legendCell = sheet.getCell(2, 1);
      legendCell.value = '■ Base Pay (blue)    ■ Deduction > 0 (red)    ■ Bonus/Credit > 0 (green)    ■ Net Salary (dark green)    ■ Payslip On Hold (amber)';
      legendCell.font = { italic: true, size: 9, color: { argb: 'FF5B6472' } };
      legendCell.alignment = { vertical: 'middle', horizontal: 'left' };
      sheet.getRow(2).height = 18;

      // ---- Row 3: Header ----
      const headerRowNum = 3;
      headers.forEach((h, i) => {
        const cell = sheet.getCell(headerRowNum, i + 1);
        cell.value = h;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL } };
        cell.font = { bold: true, color: { argb: HEADER_FONT } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = {
          top: { style: 'thin', color: { argb: GRID_COLOR } },
          left: { style: 'thin', color: { argb: GRID_COLOR } },
          bottom: { style: 'medium', color: { argb: OUTER_COLOR } }, // strong divider under header
          right: { style: 'thin', color: { argb: GRID_COLOR } },
        };
      });
      sheet.getRow(headerRowNum).height = 32;

      // Column widths (set directly, since we built rows manually above)
      const currencyFmt = '#,##0.00';
      const colWidths = [22, 14, 14, 16, 12, 14, 12, 14, 12, 14, 12, 14, 12, 14, 12, 14, 10, 14, 12, 12, 12, 12, 12, 16, 16];
      const numFmtCols = new Set([2, 3, 5, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 24]); // 0-indexed cols with currency
      colWidths.forEach((w, i) => { sheet.getColumn(i + 1).width = w; });

      // ---- Data rows ----
      const firstDataRow = headerRowNum + 1;
      const deductionCols = [5, 7, 9, 11, 13, 15, 17, 19, 20, 21]; // 0-indexed: leaveDed, tsDed, punchDed, sandwichDed, permDed, hourlyDed, advanceDed, pf, esi, tax
      const basePayCols = [2, 3];  // ctc, monthlySalary
      const creditCols = [22, 23]; // bonus, prevBalance
      const netCol = 24;           // net salary
      const nameCol = 0;

      items.forEach((item: any, idx: number) => {
        const rowNum = firstDataRow + idx;
        const rowValues = rows[idx];
        const isOnHold = !!item.payslip_hold_reason || item.payslip_status === 'hold' || item.payslip_status === 'on_hold';
        const isBandedRow = idx % 2 === 1;

        rowValues.forEach((val: any, colIdx: number) => {
          const cell = sheet.getCell(rowNum, colIdx + 1);
          cell.value = val;
          if (numFmtCols.has(colIdx)) cell.numFmt = currencyFmt;

          cell.border = gridBorder;

          if (colIdx === netCol) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NET_FILL } };
            cell.font = { bold: true, color: { argb: NET_FONT } };
          } else if (isOnHold) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HOLD_FILL } };
            cell.font = { color: { argb: HOLD_FONT } };
          } else if (basePayCols.includes(colIdx)) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BASE_PAY_FILL } };
          } else if (deductionCols.includes(colIdx) && typeof val === 'number' && val > 0) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: DEDUCTION_FILL } };
            cell.font = { color: { argb: DEDUCTION_FONT } };
          } else if (creditCols.includes(colIdx) && typeof val === 'number' && val > 0) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: CREDIT_FILL } };
          } else if (isBandedRow) {
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BAND_FILL } };
          }

          if (colIdx === nameCol) {
            cell.font = { ...(cell.font || {}), bold: true };
            cell.alignment = { vertical: 'middle', horizontal: 'left' };
          } else {
            cell.alignment = { vertical: 'middle', horizontal: colIdx <= 1 ? 'left' : 'center' };
          }
        });

        sheet.getRow(rowNum).height = 18;
      });

      // ---- Totals row ----
      const totalRowNum = firstDataRow + items.length;
      const sumCols = [2, 3, 5, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 24]; // every currency column
      for (let c = 1; c <= COL_COUNT; c++) {
        const cell = sheet.getCell(totalRowNum, c);
        const colIdx = c - 1;
        if (colIdx === 0) {
          cell.value = 'TOTAL';
        } else if (sumCols.includes(colIdx)) {
          const colLetter = sheet.getColumn(c).letter;
          cell.value = { formula: `SUM(${colLetter}${firstDataRow}:${colLetter}${totalRowNum - 1})` };
          cell.numFmt = currencyFmt;
        }
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TOTAL_FILL } };
        cell.font = { bold: true, color: { argb: TOTAL_FONT } };
        cell.alignment = { vertical: 'middle', horizontal: colIdx === 0 ? 'left' : 'center' };
        cell.border = {
          top: { style: 'medium', color: { argb: OUTER_COLOR } },
          left: { style: 'thin', color: { argb: GRID_COLOR } },
          bottom: { style: 'medium', color: { argb: OUTER_COLOR } },
          right: { style: 'thin', color: { argb: GRID_COLOR } },
        };
      }
      sheet.getRow(totalRowNum).height = 22;

      // ---- Strong outer border around the whole table (header through totals) ----
      for (let r = headerRowNum; r <= totalRowNum; r++) {
        const leftCell = sheet.getCell(r, 1);
        const rightCell = sheet.getCell(r, COL_COUNT);
        leftCell.border = { ...leftCell.border, left: { style: 'medium', color: { argb: OUTER_COLOR } } };
        rightCell.border = { ...rightCell.border, right: { style: 'medium', color: { argb: OUTER_COLOR } } };
      }
      for (let c = 1; c <= COL_COUNT; c++) {
        const topCell = sheet.getCell(headerRowNum, c);
        const bottomCell = sheet.getCell(totalRowNum, c);
        topCell.border = { ...topCell.border, top: { style: 'medium', color: { argb: OUTER_COLOR } } };
        bottomCell.border = { ...bottomCell.border, bottom: { style: 'medium', color: { argb: OUTER_COLOR } } };
      }

      // Autofilter on the header row (lets the user filter/sort in Excel)
      sheet.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: headerRowNum, column: COL_COUNT } };

      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Payroll_${getMonthName(payroll.month)}_${payroll.year}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Export failed', err);
      showToast('error', 'Failed to download payroll');
    }
  }

  function getEmployeeDeductionLines(item: PayrollItemWithEmployee, payroll: PayrollType) {
    type DeductionLine = { date: string; reason: string; calculation: string; amount: number };
    const lines: DeductionLine[] = [];
    const addLine = (date: string, reason: string, calculation: string, amount: number) => {
      if (amount > 0) lines.push({ date, reason, calculation, amount });
    };
    const addAllocatedLines = (
      details: { date: string; days?: number }[],
      reason: string,
      calculation: (days: number, amount: number) => string,
      total: number
    ) => {
      if (total <= 0 || details.length === 0) return false;
      const weights = details.map(detail => Math.max(0, detail.days ?? 1));
      const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
      if (weightTotal <= 0) return false;
      const totalCents = Math.round(total * 100);
      let allocatedCents = 0;
      details.forEach((detail, index) => {
        const cents = index === details.length - 1
          ? totalCents - allocatedCents
          : Math.min(Math.round(totalCents * weights[index] / weightTotal), totalCents - allocatedCents);
        allocatedCents += cents;
        const amount = cents / 100;
        addLine(
          formatReportDate(detail.date),
          reason,
          calculation(weights[index], amount),
          amount
        );
      });
      return true;
    };

    const unpaidLeaveDetails = item.unpaid_leave_details || [];
    const leaveDeduction = safeNumber(item.leave_deduction);
    if (!addAllocatedLines(
      unpaidLeaveDetails,
      'Unpaid leave',
      (days, amount) => `${days} unpaid leave day(s); allocated from the payroll leave deduction (INR ${formatCurrency(amount)})`,
      leaveDeduction
    )) {
      addLine(
        'Payroll period',
        'Unpaid leave deduction',
        `${safeNumber(item.unpaid_leaves)} unpaid day(s); date-level amount is not retained in the payroll record`,
        leaveDeduction
      );
    }

    const timesheetDeduction = getTimesheetDeduction(item);
    const missingTimesheetDates = item.missing_dates || [];
    const duplicateTimesheetDates = item.timesheet_duplicate_dates || [];
    const payableTimesheetDays = getTimesheetPayableMissingDays(item);
    const timesheetExceptionDays = getTimesheetExceptionDaysApplied(item);
    if (timesheetDeduction > 0) {
      if (duplicateTimesheetDates.length > 0) {
        const duplicateDateSet = new Set(duplicateTimesheetDates);
        const payableTimesheetDates = timesheetExceptionDays === 0
          ? missingTimesheetDates.filter(date => !duplicateDateSet.has(date))
          : missingTimesheetDates;
        const dateLabel = payableTimesheetDates.length > 0
          ? `Timesheet dates (${payableTimesheetDates.map(formatReportDate).join(', ')})`
          : 'Payroll period';
        const overlapNote = `Same-date overlaps (${duplicateTimesheetDates.map(formatReportDate).join(', ')}) are charged once under Missing punch, not again under timesheets.`;
        addLine(
          dateLabel,
          'Timesheet not submitted',
          `${payableTimesheetDays} payable missing day(s); ${overlapNote}${timesheetExceptionDays > 0 ? ` ${timesheetExceptionDays} timesheet day(s) also excepted; specific waived dates are not retained.` : ''}`,
          timesheetDeduction
        );
      } else if (timesheetExceptionDays === 0 && missingTimesheetDates.length === payableTimesheetDays && missingTimesheetDates.length > 0) {
        addAllocatedLines(
          missingTimesheetDates.map(date => ({ date })),
          'Timesheet not submitted',
          (_days, amount) => `Generated timesheet deduction allocated across ${payableTimesheetDays} payable day(s); INR ${formatCurrency(amount)} for this date`,
          timesheetDeduction
        );
      } else {
        addLine(
          missingTimesheetDates.length
            ? `Multiple dates (${missingTimesheetDates.map(formatReportDate).join(', ')}); waived dates not specified`
            : 'Payroll period',
          'Timesheet not submitted',
          `${payableTimesheetDays} payable missing day(s); using the generated payroll deduction${timesheetExceptionDays > 0 ? ` after ${timesheetExceptionDays} waived day(s)` : ''}`,
          timesheetDeduction
        );
      }
    }

    const missingPunchDeduction = getMissingPunchDeduction(item);
    const exceptedPunchDates = new Set(getMissingPunchExceptionDates(item));
    const payablePunchDates = (item.missing_punch_dates || []).filter(date => !exceptedPunchDates.has(date));
    if (!addAllocatedLines(
      payablePunchDates.map(date => ({ date })),
      'Missing punch',
      (_days, amount) => `Generated missing-punch deduction allocated across ${payablePunchDates.length} payable day(s); INR ${formatCurrency(amount)} for this date`,
      missingPunchDeduction
    )) {
      addLine(
        'Payroll period',
        'Missing punch',
        `${safeNumber(item.missing_punches)} missing-punch day(s); date-level amount is not retained in the payroll record`,
        missingPunchDeduction
      );
    }

    const sandwichDates = item.sandwich_dates || [];
    addAllocatedLines(
      sandwichDates.map(date => ({ date })),
      'Sunday sandwich deduction',
      (_days, amount) => `Generated sandwich deduction allocated across ${sandwichDates.length} day(s); INR ${formatCurrency(amount)} for this date`,
      safeNumber(item.sandwich_deduction_amount)
    );

    const period = `${getMonthName(payroll.month)} ${payroll.year}`;
    const fixedDeductions: { reason: string; amount: number; calculation: string }[] = [
      { reason: 'Approved permission / permission shortfall', amount: safeNumber(item.permission_deduction), calculation: `${safeNumber(item.permission_hours)} permission hour(s); generated deduction` },
      {
        reason: 'Late attendance / insufficient daily hours',
        amount: safeNumber(item.hourly_deduction),
        calculation: item.hourly_deduction_breakdown
          ? `${item.hourly_deduction_breakdown.totalHours}h = ${item.hourly_deduction_breakdown.fullDayBlocks} full-day block(s) (${formatCurrency(item.hourly_deduction_breakdown.fullDayDeduction)}) + ${item.hourly_deduction_breakdown.halfDayBlocks} half-day block(s) (${formatCurrency(item.hourly_deduction_breakdown.halfDayDeduction)}) + ${item.hourly_deduction_breakdown.remainingHours}h hourly (${formatCurrency(item.hourly_deduction_breakdown.remainingHoursDeduction)})`
          : `${safeNumber(item.hourly_short_hours)} deductible hour(s); daily date-level allocation is not retained in the payroll record`,
      },
      { reason: 'Salary advance repayment', amount: safeNumber(item.advance_deduction), calculation: 'Amount recorded on the generated payroll item' },
      { reason: 'Provident Fund', amount: safeNumber(item.pf_deduction), calculation: 'Amount recorded on the generated payroll item' },
      { reason: 'Employee State Insurance', amount: safeNumber(item.esi_deduction), calculation: 'Amount recorded on the generated payroll item' },
      { reason: 'Tax', amount: safeNumber(item.tax_deduction), calculation: 'Amount recorded on the generated payroll item' },
      { reason: 'Loan repayment', amount: safeNumber(item.loan_deduction), calculation: 'Amount recorded on the generated payroll item' },
    ];
    fixedDeductions.forEach(deduction => {
      addLine(period, deduction.reason, deduction.calculation, deduction.amount);
    });
    return lines;
  }

  function formatReportDate(value: string) {
    if (!value || value === 'Payroll period') return value;
    const date = new Date(`${value}T00:00:00`);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-IN');
  }

  function formatReportAmount(amount: number) {
    return new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  }

  async function downloadEmployeeSalaryReport(payroll: PayrollType, item: PayrollItemWithEmployee, format: 'pdf' | 'excel') {
    try {
      const employee = item.employee;
      const name = employee?.name || 'Employee';
      const safeName = name.replace(/[^a-z0-9-_]+/gi, '_');
      const monthName = `${getMonthName(payroll.month)}_${payroll.year}`;
      const salary = getSalaryBreakdown(safeNumber(item.monthly_salary));
      const netSalary = getNetSalary(item, payroll.month, payroll.year);
      const deductionLines = getEmployeeDeductionLines(item, payroll);
      const totalDeductions = deductionLines.reduce((sum, line) => sum + line.amount, 0);
      const balanceAdjustmentRows = item.paid_balance_adjustment_applied
        ? [
          ['Recalculated salary', 'Before subtracting prior payments', 'Latest payroll calculation', formatReportAmount(safeNumber(item.paid_balance_recalculated_total))],
          [
            `Already paid${item.paid_balance_previous_version ? ` (V${item.paid_balance_previous_version})` : ''}`,
            'Latest previous Paid version',
            'Deducted once from this recalculation',
            `-${formatReportAmount(safeNumber(item.paid_balance_previous_amount))}`,
          ],
          ...(safeNumber(item.paid_balance_previous_advance_repayment) > 0
            ? [[
              `Advance repayment${item.paid_balance_previous_version ? ` (V${item.paid_balance_previous_version})` : ''}`,
              'Already settled by prior payroll',
              'Counted toward salary already processed',
              `-${formatReportAmount(safeNumber(item.paid_balance_previous_advance_repayment))}`,
            ]]
            : []),
          ...(safeNumber(item.paid_balance_overpayment) > 0
            ? [['Overpayment adjustment', 'Prior paid exceeds recalculated salary', 'No additional payment is due', formatReportAmount(safeNumber(item.paid_balance_overpayment))]]
            : []),
          ['Balance payable', 'Current payroll version', 'Amount payable after prior payments', formatReportAmount(netSalary)],
        ]
        : [];
      const calendarDays = new Date(payroll.year, payroll.month, 0).getDate();
      const calculationDays = safeNumber(item.calculation_days) || safeNumber(item.working_days) || calendarDays;
      const attendanceDates = item.attendance_dates || [];
      const incompletePunchDates = item.incomplete_punch_dates || [];
      const incompletePunchTimes = item.incomplete_punch_times || {};
      const leaveDates = item.leave_dates || [];
      const missingTimesheetDates = item.missing_dates || [];
      const missingPunchDates = item.missing_punch_dates || [];
      const holidayDates = item.holiday_dates || [];
      const isCustom = item.calculation_type === 'custom';
      const isWorkingDays = item.calculation_type === 'working_days';
      const daysForRate = isWorkingDays ? safeNumber(item.working_days) || 26 : calendarDays;
      const daysToPay = isCustom && safeNumber(item.calculation_days) > 0
        ? safeNumber(item.calculation_days)
        : isWorkingDays ? daysForRate : calendarDays;
      const perDaySalary = safeNumber(item.monthly_salary) / daysForRate;
      const sundayEarnings = perDaySalary * safeNumber(item.sunday_work_days);
      const basePayable = perDaySalary * daysToPay;
      const grossPayable = basePayable + sundayEarnings + safeNumber(item.bonus) + safeNumber(item.previous_month_balance);
      const salaryProration = safeNumber(item.monthly_salary) > 0 ? basePayable / safeNumber(item.monthly_salary) : 0;
      const leaveLines = deductionLines.filter(line => line.reason.toLowerCase().includes('leave'));
      const timesheetLines = deductionLines.filter(line => line.reason.toLowerCase().includes('timesheet'));
      const punchLines = deductionLines.filter(line => line.reason.toLowerCase().includes('punch'));
      const otherDeductionLines = deductionLines.filter(line => !leaveLines.includes(line) && !timesheetLines.includes(line) && !punchLines.includes(line));
      const leaveRows = (item.leave_details || []).map(leaveDetail => {
        const date = leaveDetail.date;
        const leaveLine = leaveLines.find(line => line.date === formatReportDate(date));
        return [
          formatReportDate(date),
          `${leaveDetail.type || item.leave_type || 'Leave'} - ${leaveDetail.status}`,
          leaveLine?.calculation || `${leaveDetail.days} day(s); no leave deduction recorded`,
          leaveLine ? formatReportAmount(leaveLine.amount) : '—',
        ];
      });
      if (leaveRows.length === 0 && (safeNumber(item.total_leaves) > 0 || safeNumber(item.unpaid_leaves) > 0 || leaveDates.length > 0)) {
        leaveRows.push([
          'Payroll period',
          'Leave totals (date-level status unavailable)',
          `${safeNumber(item.total_leaves) || leaveDates.length} total day(s); ${safeNumber(item.paid_leaves)} paid; ${safeNumber(item.unpaid_leaves)} unpaid. ${leaveDates.length} leave date(s) are in the snapshot, but their individual status was not retained.`,
          leaveLines.length ? formatReportAmount(leaveLines.reduce((sum, line) => sum + line.amount, 0)) : '—',
        ]);
      }
      const reportRows = (lines: typeof deductionLines) => lines.map(line => [
        line.date,
        line.reason,
        line.calculation,
        formatReportAmount(line.amount),
      ]);
      const reportColumns = ['Date / Component', 'Reason / Details', 'Calculation', 'Amount (INR)'];
      const attendanceRows = [
        ['Payroll calculation', `${calculationDays} payable days`, `${safeNumber(item.working_days)} working days recorded`, '—'],
        ['Complete punches', `${attendanceDates.length} date(s)`, attendanceDates.map(formatReportDate).join(', ') || 'No dates available', '—'],
        ['Incomplete punches', `${incompletePunchDates.length} date(s)`, incompletePunchDates.map(date => `${formatReportDate(date)}${incompletePunchTimes[date] ? ` at ${incompletePunchTimes[date]}` : ''}`).join(', ') || 'None recorded', '—'],
        ['Holidays', `${safeNumber(item.holiday_count)} day(s)`, holidayDates.map(formatReportDate).join(', ') || 'No dates available', '—'],
      ];
      const salaryRows = [
        ['Basic salary', formatReportAmount(salary.basic_salary), formatReportAmount(salary.basic_salary * salaryProration), ''],
        ['HRA', formatReportAmount(salary.hra), formatReportAmount(salary.hra * salaryProration), ''],
        ['Conveyance', formatReportAmount(salary.conveyance), formatReportAmount(salary.conveyance * salaryProration), ''],
        ['Medical allowance', formatReportAmount(salary.medical), formatReportAmount(salary.medical * salaryProration), ''],
        ['Special allowance', formatReportAmount(salary.special_allowance), formatReportAmount(salary.special_allowance * salaryProration), ''],
        ['Monthly salary', formatReportAmount(item.monthly_salary), formatReportAmount(item.monthly_salary), `${calculationDays} calculation days`],
        ['Sunday / OD earnings', formatReportAmount(sundayEarnings), formatReportAmount(sundayEarnings), `${safeNumber(item.sunday_work_days)} day(s)`],
        ['Bonus', formatReportAmount(item.bonus), formatReportAmount(item.bonus), ''],
        ['Previous month balance', formatReportAmount(safeNumber(item.previous_month_balance)), formatReportAmount(safeNumber(item.previous_month_balance)), ''],
      ];

      if (format === 'excel') {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Payroll System';
        const sheet = workbook.addWorksheet('Salary Statement', {
          views: [{ state: 'frozen', ySplit: 2 }],
          pageSetup: { orientation: 'portrait', fitToPage: true, fitToWidth: 1 },
        });
        sheet.columns = [
          { width: 34 }, { width: 30 }, { width: 74 }, { width: 20 },
        ];
        sheet.mergeCells('A1:D1');
        sheet.getCell('A1').value = `Employee Salary Statement — ${monthName.replace('_', ' ')}`;
        sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
        sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF17365D' } };
        sheet.getCell('A1').alignment = { horizontal: 'center', vertical: 'middle' };
        sheet.getRow(1).height = 30;

        const addSection = (title: string, rows: (string | number)[][]) => {
          const titleRow = sheet.addRow([title]);
          sheet.mergeCells(titleRow.number, 1, titleRow.number, 4);
          titleRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
          titleRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF315A85' } };
          rows.forEach(row => sheet.addRow(row));
        };
        addSection('Employee Details', [
          ['Employee Name', name, 'Employee ID', employee?.employee_code || employee?.id || item.employee_id],
          ['Designation', employee?.designation || '—', 'Payroll Month', `${getMonthName(payroll.month)} ${payroll.year}`],
          ['Calculation days', calculationDays, 'Working days recorded', safeNumber(item.working_days)],
        ]);
        addSection('Salary Structure', [
          ['Component', 'Monthly amount (INR)', 'Payable amount (INR)', 'Notes'],
          ...salaryRows,
        ]);
        addSection('Attendance Summary', [reportColumns, ...attendanceRows]);
        addSection('Leaves', [
          ['Date', 'Leave type / status', 'Calculation / details', 'Deduction (INR)'],
          ...(leaveRows.length ? leaveRows : [['—', 'No leave recorded', 'No leave dates for this period', '—']]),
        ]);
        addSection('Missing Timesheets', [
          reportColumns,
          ...(timesheetLines.length ? reportRows(timesheetLines) : [[
            '—',
            'No timesheet deduction',
            missingTimesheetDates.length ? `${missingTimesheetDates.length} missing date(s), waived or no deduction recorded` : 'No missing dates recorded',
            '—',
          ]]),
        ]);
        addSection('Missing Punches', [
          reportColumns,
          ...(punchLines.length ? reportRows(punchLines) : [[
            '—',
            'No missing-punch deduction',
            missingPunchDates.length ? `${missingPunchDates.length} missing date(s), excepted or no deduction recorded` : 'No missing punch dates recorded',
            '—',
          ]]),
        ]);
        addSection('Other Deductions', [
          reportColumns,
          ...(otherDeductionLines.length ? reportRows(otherDeductionLines) : [['—', 'No other deductions', 'No other deductions recorded', '—']]),
        ]);
        if (balanceAdjustmentRows.length > 0) {
          addSection('Paid Balance Adjustment', [
            ['Component', 'Details', 'Calculation', 'Amount (INR)'],
            ...balanceAdjustmentRows,
          ]);
        }
        addSection('Payroll Summary', [
          ['Summary', 'Amount (INR)', '', ''],
          ['Gross payable before deductions', formatReportAmount(grossPayable), '', ''],
          ['Total deductions', formatReportAmount(totalDeductions), '', ''],
          ['Final net payable salary', formatReportAmount(netSalary), '', ''],
        ]);
        sheet.eachRow(row => {
          row.eachCell(cell => {
            cell.alignment = { vertical: 'middle', wrapText: true, ...(cell.alignment || {}) };
          });
        });
        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `Salary_Statement_${safeName}_${monthName}.xlsx`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
      } else {
        const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
        let y = 16;
        doc.setFontSize(16);
        doc.setTextColor(23, 54, 93);
        doc.text('Employee Salary Statement', 14, y);
        doc.setFontSize(10);
        doc.setTextColor(60, 70, 80);
        doc.text(`${getMonthName(payroll.month)} ${payroll.year}`, 14, y + 7);
        y += 14;
        const addPdfSection = (
          title: string,
          rows: string[][],
          headers = ['Date / Component', 'Reason / Details', 'Calculation', 'Amount (INR)']
        ) => {
          if (y > doc.internal.pageSize.getHeight() - 50) {
            doc.addPage();
            y = 16;
          }
          doc.setFontSize(11);
          doc.setTextColor(23, 54, 93);
          doc.text(title, 14, y + 4);
          autoTable(doc, {
            startY: y + 7,
            head: [headers],
            body: rows.length ? rows : [['—', 'No details recorded', '—', '—']],
            theme: 'striped',
            headStyles: { fillColor: [49, 90, 133], fontSize: 8 },
            columnStyles: { 0: { cellWidth: 30 }, 1: { cellWidth: 43 }, 2: { cellWidth: 78 }, 3: { cellWidth: 30, halign: 'right' } },
            styles: { fontSize: 8, cellPadding: 2, overflow: 'linebreak' },
            margin: { left: 14, right: 14 },
          });
          y = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || y + 15;
          y += 7;
        };
        addPdfSection('Employee Details', [
          ['Employee name', name, 'Employee ID', employee?.employee_code || employee?.id || item.employee_id],
          ['Designation', employee?.designation || '—', 'Payroll month', `${getMonthName(payroll.month)} ${payroll.year}`],
        ]);
        addPdfSection('Salary Structure', salaryRows, ['Component', 'Monthly amount (INR)', 'Payable amount (INR)', 'Notes']);
        addPdfSection('Attendance Summary', attendanceRows);
        addPdfSection('Leaves', leaveRows);
        addPdfSection('Missing Timesheets', timesheetLines.length ? reportRows(timesheetLines) : [[
          '—', 'No timesheet deduction', missingTimesheetDates.length ? `${missingTimesheetDates.length} missing date(s), waived or no deduction recorded` : 'No missing dates recorded', '—',
        ]]);
        addPdfSection('Missing Punches', punchLines.length ? reportRows(punchLines) : [[
          '—', 'No missing-punch deduction', missingPunchDates.length ? `${missingPunchDates.length} missing date(s), excepted or no deduction recorded` : 'No missing punch dates recorded', '—',
        ]]);
        addPdfSection('Other Deductions', reportRows(otherDeductionLines));
        if (balanceAdjustmentRows.length > 0) {
          addPdfSection('Paid Balance Adjustment', balanceAdjustmentRows);
        }
        addPdfSection('Payroll Summary', [
          ['Gross payable before deductions', 'Generated payroll amount', 'Gross salary and earnings', formatReportAmount(grossPayable)],
          ['Total deductions', 'As itemized above', 'Generated payroll deductions', formatReportAmount(totalDeductions)],
          ['Final net payable salary', 'Amount payable', 'Generated payroll net salary', formatReportAmount(netSalary)],
        ]);
        doc.save(`Salary_Statement_${safeName}_${monthName}.pdf`);
      }
      setEmployeeReportItem(null);
    } catch (error) {
      console.error('Employee salary statement export failed:', error);
      showToast('error', 'Failed to download employee salary statement');
    }
  }

  async function openPastAnalysis(payroll: PayrollType) {
    try {
      const response = await fetch(`/api/payroll-items/analysis/${payroll.id}`);
      if (!response.ok) throw new Error('Failed to fetch payroll items');
      const items = await response.json();
      const empIds = items.map((i: any) => i.employee?.id).filter(Boolean);

      setPastAnalysisPayroll(payroll);
      setPastAnalysisEmpIds(empIds);
      setShowPastAnalysisModal(true);
    } catch (err) {
      console.error(err);
      showToast('error', 'Failed to load analysis data');
    }
  }

  // Read from the live `payrolls` list (not the copy held in analysisPayroll) so the modal
  // reflects a lock/unlock immediately.
  const analysisIsLocked = analysisPayroll ? !!payrolls.find(p => p.id === analysisPayroll.id)?.is_locked : false;

  const monthOptions = Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: getMonthName(i + 1) }));
  const yearOptions = [2024, 2025, 2026, 2027].map(y => ({ value: String(y), label: String(y) }));

  const statusVariant = (s: string) => {
    if (s === 'paid') return 'success';
    if (s === 'completed') return 'info';
    if (s === 'processing') return 'warning';
    return 'neutral';
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-slate-500 dark:text-slate-400 text-sm">Manage monthly payroll runs</p>
        </div>
        <Button icon={<Play size={16} />} onClick={() => setShowConfigModal(true)}>
          Generate Payroll
        </Button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {[
          { label: 'Total Payrolls', value: payrolls.length, icon: <Calculator size={18} className="text-blue-600" />, bg: 'bg-blue-100 dark:bg-blue-900/30' },
          { label: 'Total Disbursed', value: formatCurrency(payrolls.filter(p => p.status === 'paid').reduce((s, p) => s + p.total_amount, 0)), icon: <DollarSign size={18} className="text-emerald-600" />, bg: 'bg-emerald-100 dark:bg-emerald-900/30' },
          { label: 'Pending Payment', value: payrolls.filter(p => p.status !== 'paid').length, icon: <AlertTriangle size={18} className="text-amber-600" />, bg: 'bg-amber-100 dark:bg-amber-900/30' },
        ].map(item => (
          <Card key={item.label}>
            <div className="flex items-center gap-3">
              <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${item.bg}`}>
                {item.icon}
              </div>
              <div>
                <p className="text-xs text-slate-500 dark:text-slate-400">{item.label}</p>
                <p className="font-bold text-slate-800 dark:text-white">{item.value}</p>
              </div>
            </div>
          </Card>
        ))}
      </div>

      <Card padding={false}>
        <div className="p-4 border-b border-slate-200 dark:border-slate-700">
          <p className="font-semibold text-slate-800 dark:text-white text-sm">Payroll History</p>
        </div>
        <div className="overflow-x-auto">
          {loading ? (
            <div className="p-5"><TableSkeleton rows={4} cols={5} /></div>
          ) : payrolls.length === 0 ? (
            <div className="py-16 text-center">
              <Calculator size={36} className="mx-auto text-slate-300 dark:text-slate-600 mb-3" />
              <p className="text-slate-500 dark:text-slate-400 text-sm">No payrolls generated yet</p>
              <p className="text-slate-400 dark:text-slate-500 text-xs mt-1">Click "Generate Payroll" to get started</p>
            </div>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 dark:border-slate-700">
                  {['Period', 'Employees', 'Total Amount', 'Status', 'Generated', 'Actions'].map(h => (
                    <th key={h} className={`py-3 px-4 text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider text-left ${h === 'Actions' ? 'text-right' : ''}`}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {payrolls.map(payroll => (
                  <React.Fragment key={payroll.id}>
                    <tr className="border-b border-slate-50 dark:border-slate-700/30 hover:bg-slate-50/50 dark:hover:bg-slate-700/20 transition-colors">
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <p className="font-medium text-slate-700 dark:text-slate-200 text-xs">{getMonthName(payroll.month)} {payroll.year}</p>
                          <span
                            className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-300"
                            title={payroll.regeneration_reason ? `Regeneration reason: ${payroll.regeneration_reason}` : 'First payroll generated for this period'}
                          >
                            V{payroll.version || 1}
                          </span>
                          {payroll.balance_adjustment_mode === 'balance' && (
                            <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400">
                              Balance
                            </span>
                          )}
                          {payroll.is_locked && (
                            <span
                              className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400"
                              title={`Locked${payroll.locked_at ? ' on ' + new Date(payroll.locked_at).toLocaleString('en-IN') : ''}${payroll.locked_by ? ' by ' + payroll.locked_by : ''}`}
                            >
                              <Lock size={10} /> Locked
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <span className="text-xs text-slate-500 dark:text-slate-400">{payroll.employee_count} employees</span>
                      </td>
                      <td className="py-3 px-4">
                        <span className="font-semibold text-slate-700 dark:text-slate-200 text-xs">{formatCurrency(payroll.total_amount)}</span>
                      </td>
                      <td className="py-3 px-4">
                        <Badge variant={statusVariant(payroll.status)} dot>
                          {payroll.status}
                        </Badge>
                      </td>
                      <td className="py-3 px-4">
                        <span className="text-xs text-slate-400">
                          {payroll.generated_at ? new Date(payroll.generated_at).toLocaleDateString('en-IN') : '—'}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-2">
                          {payroll.status === 'completed' && (
                            <Button size="sm" variant="secondary" icon={<CheckCircle2 size={12} />} onClick={() => markAsPaid(payroll)}>
                              Mark Paid
                            </Button>
                          )}
                          <button
                            onClick={() => openPastAnalysis(payroll)}
                            className="p-1.5 text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400 rounded-lg hover:bg-indigo-50 dark:hover:bg-indigo-900/30 transition-colors"
                            title="View Analysis"
                          >
                            <span className="text-sm">📊</span>
                          </button>
                          <button
                            onClick={() => downloadPayrollExcel(payroll)}
                            className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-900/30 transition-colors"
                            title="Download Excel"
                          >
                            <FileSpreadsheet size={16} />
                          </button>
                          <button
                            onClick={() => togglePayrollLock(payroll)}
                            disabled={lockingPayrollId === payroll.id}
                            className={`p-1.5 rounded-lg transition-colors disabled:opacity-50 ${payroll.is_locked ? 'text-amber-600 hover:text-amber-700 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-900/30' : 'text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/30'}`}
                            title={payroll.is_locked ? 'Locked — click to unlock' : 'Lock payroll (freeze its values)'}
                          >
                            {payroll.is_locked ? <Lock size={16} /> : <Unlock size={16} />}
                          </button>
                          <button
                            onClick={() => deletePayroll(payroll)}
                            disabled={!!payroll.is_locked}
                            className={`p-1.5 rounded-lg transition-colors ${payroll.is_locked ? 'text-slate-300 dark:text-slate-600 cursor-not-allowed' : 'text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30'}`}
                            title={payroll.is_locked ? 'Locked payrolls cannot be deleted — unlock first' : 'Delete payroll'}
                          >
                            <Trash2 size={16} />
                          </button>
                          <button
                            onClick={() => loadPayrollAnalysis(payroll)}
                            className="p-1.5 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors"
                            title="View leave and timesheet analysis"
                          >
                            <Eye size={16} />
                          </button>
                          <button
                            onClick={async () => {
                              if (selectedPayroll?.id === payroll.id) {
                                setSelectedPayroll(null);
                              } else {
                                setSelectedPayroll(payroll);
                                await loadPayrollItems(payroll.id);
                              }
                            }}
                            className="p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-900/30 transition-colors"
                            title="Toggle payroll row"
                          >
                            {selectedPayroll?.id === payroll.id ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                          </button>
                        </div>
                      </td>
                    </tr>
                    {selectedPayroll?.id === payroll.id && (
                      <tr key={`${payroll.id}-detail`}>
                        <td colSpan={6} className="bg-slate-50 dark:bg-slate-800/50 px-4 py-4">
                          <PayrollBreakdown
                            items={payrollItems}
                            loading={loadingItems}
                            onDownloadEmployee={setEmployeeReportItem}
                            month={payroll.month}
                            year={payroll.year}
                            payrollId={payroll.id}
                            onStatusChange={() => loadPayrollItems(payroll.id)}
                            locked={!!payroll.is_locked}
                            onEdit={payroll.is_locked ? undefined : (item) => {
                              setEditingItem(item);
                              setSundayInput(String(item.sunday_work_days || 0));
                              setBonusInput(String(item.bonus || 0));
                              setPreviousMonthBalanceInput(String((item as any).previous_month_balance || 0));
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </Card>

      <Modal
        isOpen={!!analysisPayroll}
        onClose={() => setAnalysisPayroll(null)}
        title={analysisPayroll ? `Payroll analysis for ${getMonthName(analysisPayroll.month)} ${analysisPayroll.year}` : 'Payroll analysis'}
        size="lg"
        footer={
          <div className="flex justify-between items-center w-full">
            <Button
              variant="outline"
              onClick={handleRefreshPayroll}
              disabled={refreshing || !!analysisIsLocked}
              title={analysisIsLocked ? 'Locked — unlock this payroll to refresh' : undefined}
              className="gap-2 text-indigo-600 border-indigo-200 hover:bg-indigo-50"
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
              {refreshing ? 'Refreshing...' : 'Refresh External Data'}
            </Button>
            <div className="flex gap-3">
              <Button variant="outline" onClick={() => setAnalysisPayroll(null)}>Close</Button>
            </div>
          </div>
        }
      >
        {analysisLoading ? (
          <div className="p-5"><TableSkeleton rows={4} cols={7} /></div>
        ) : (
          <div className="space-y-3">
            {analysisIsLocked && (
              <div className="flex items-center gap-2 text-xs px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 dark:bg-amber-900/20 dark:border-amber-800 dark:text-amber-400">
                <Lock size={14} />
                <span>This payroll is <b>locked</b>. These values are frozen and won't change when attendance, leaves, timesheets, holidays or settings change. Unlock it from Payroll History to edit or refresh.</span>
              </div>
            )}
            <p className="text-xs text-slate-500 dark:text-slate-400">This view shows the LMS leave record and whether the employee submitted their timesheet for the selected payroll month.</p>
            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-slate-100 dark:bg-slate-700/50 border-b border-slate-200 dark:border-slate-700">
                    {['Employee', 'Leave Taken', 'Leave Source', 'Timesheet Status', 'Missing TS', 'TS Detection', 'Missing Punch', 'Punch Ded.', 'Sandwich', 'Sandwich Ded.', 'Permissions', 'Perm. Ded.', 'Hourly Short', 'Hourly Ded.', 'Holidays', 'Advance', 'Sunday Work', 'Net Salary', 'Actions'].map(h => (
                      <th key={h} className="py-2 px-3 text-left font-semibold text-slate-600 dark:text-slate-300 whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...analysisItems].sort((a, b) => (a.employee?.name || '').localeCompare(b.employee?.name || '', undefined, { sensitivity: 'base' })).map(item => (
                    <tr key={item.id} className="border-b border-slate-100 dark:border-slate-700/30 hover:bg-white dark:hover:bg-slate-700/30">
                      <td className="py-2 px-3 font-medium text-slate-700 dark:text-slate-200">{item.employee?.name}</td>
                      <td className="py-2 px-3 text-slate-600 dark:text-slate-300">
                        {(item as any).total_leaves ?? item.unpaid_leaves} day{((item as any).total_leaves ?? item.unpaid_leaves) === 1 ? '' : 's'}
                        {item.unpaid_leaves > 0 && <span className="text-red-500 dark:text-red-400"> ({item.unpaid_leaves} unpaid)</span>}
                      </td>
                      <td className="py-2 px-3 text-slate-500 dark:text-slate-400">{item.leave_source || 'N/A'}</td>
                      <td className="py-2 px-3 text-slate-500 dark:text-slate-400">{item.timesheet_status || 'Unknown'}</td>
                      <td className="py-2 px-3 text-slate-600 dark:text-slate-300">
                        <button
                          onClick={() => setMissingDatesModal({ name: item.employee?.name || 'Employee', dates: (item as any).missing_dates || [], unapproved: (item as any).timesheet_unapproved_dates || [] })}
                          className="text-left underline text-slate-600 dark:text-slate-300"
                          title="View missing timesheet dates"
                        >
                          {item.missing_timesheets} day{item.missing_timesheets === 1 ? '' : 's'}
                        </button>
                      </td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency(getTimesheetDeduction(item))}</td>
                      <td className="py-2 px-3">
                        <button
                          onClick={() => setMissingDatesModal({ name: item.employee?.name || 'Employee', dates: (item as any).missing_punch_dates || [] })}
                          className={`text-left underline ${(item as any).missing_punches > 0 ? 'text-orange-600 dark:text-orange-400 font-semibold' : 'text-slate-600 dark:text-slate-300'}`}
                          title="View missing punch dates"
                        >
                          {((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length} day{(((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length) === 1 ? '' : 's'}
                        </button>
                        {(() => {
                          const coveredDates = (item as any).covered_by_leave_dates || [];
                          if (coveredDates.length === 0) return null;
                          const odDates = (item as any).od_dates || [];
                          const odCovered = coveredDates.filter((d: string) => odDates.includes(d)).length;
                          const normalCovered = coveredDates.length - odCovered;
                          return (
                            <div className="text-[10px] text-green-600 dark:text-green-400 mt-0.5 whitespace-nowrap">
                              {odCovered > 0 && <div>{odCovered} approved OD no deduction ✓</div>}
                              {normalCovered > 0 && <div>{normalCovered} covered by leave ✓</div>}
                            </div>
                          );
                        })()}
                      </td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency(getMissingPunchDeduction(item))}</td>
                      <td className="py-2 px-3 font-medium text-slate-700 dark:text-slate-300">
                        {(item as any).sandwich_deducted_days || 0} day{(item as any).sandwich_deducted_days === 1 ? '' : 's'}
                      </td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency((item as any).sandwich_deduction_amount || 0)}</td>
                      <td className="py-2 px-3 font-medium text-slate-700 dark:text-slate-300">{(item as any).permission_hours || 0}h</td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency((item as any).permission_deduction || 0)}</td>
                      <td className="py-2 px-3 font-medium text-slate-700 dark:text-slate-300">{(item as any).hourly_short_hours || 0}h</td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency((item as any).hourly_deduction || 0)}</td>
                      <td className="py-2 px-3">
                        <Badge variant="info" dot>{item.holiday_count || 0} holidays</Badge>
                      </td>
                      <td className="py-2 px-3 text-red-500 font-medium">-{formatCurrency(item.advance_deduction || 0)}</td>
                      <td className="py-2 px-3 text-green-500 font-medium">+{item.sunday_work_days || 0} days</td>
                      <td className="py-2 px-3 font-semibold text-slate-800 dark:text-white">
                        {formatCurrency(item.net_salary)}
                        {item.paid_balance_adjustment_applied && (
                          <div className="mt-1 text-[10px] font-normal text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            <div>Recalculated: {formatCurrency(safeNumber(item.paid_balance_recalculated_total))}</div>
                            <div>
                              Already paid{item.paid_balance_previous_version ? ` (V${item.paid_balance_previous_version})` : ''}: -{formatCurrency(safeNumber(item.paid_balance_previous_amount))}
                            </div>
                            {safeNumber(item.paid_balance_previous_advance_repayment) > 0 && (
                              <div>
                                Advance repayment already settled: -{formatCurrency(safeNumber(item.paid_balance_previous_advance_repayment))}
                              </div>
                            )}
                            {safeNumber(item.paid_balance_overpayment) > 0 && (
                              <div className="text-amber-600 dark:text-amber-400">
                                Overpayment adjustment: {formatCurrency(safeNumber(item.paid_balance_overpayment))}
                              </div>
                            )}
                            <div className="font-semibold text-emerald-700 dark:text-emerald-400">
                              Balance payable: {formatCurrency(item.net_salary)}
                            </div>
                          </div>
                        )}
                        {(item as any).previous_month_balance > 0 && (
                          <div className="text-[10px] font-normal text-blue-600 dark:text-blue-400 mt-0.5">
                            incl. +{formatCurrency((item as any).previous_month_balance)} prev. month balance
                          </div>
                        )}
                      </td>
                      <td className="py-2 px-3">
                        {analysisIsLocked ? (
                          <span className="text-amber-500" title="Locked"><Lock size={14} /></span>
                        ) : (
                          <button
                            onClick={() => {
                              setEditingItem(item);
                              setSundayInput(String(item.sunday_work_days || 0));
                              setBonusInput(String(item.bonus || 0));
                              setPreviousMonthBalanceInput(String((item as any).previous_month_balance || 0));
                            }}
                            className="p-1 text-blue-600 hover:bg-blue-50 rounded"
                            title="Edit manual adjustments"
                          >
                            <Edit2 size={14} />
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={!!missingDatesModal}
        onClose={() => setMissingDatesModal(null)}
        title={missingDatesModal ? `${missingDatesModal.name} — Missing Timesheet Dates` : 'Missing Dates'}
        size="sm"
        footer={
          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setMissingDatesModal(null)}>Close</Button>
          </div>
        }
      >
        <div className="py-2">
          {missingDatesModal && missingDatesModal.dates.length > 0 ? (
            <ul className="list-disc list-inside text-sm">
              {missingDatesModal.dates.map(d => (
                <li key={d} className="py-1">
                  {new Date(d).toLocaleDateString('en-IN')}
                  {(missingDatesModal.unapproved || []).includes(d)
                    ? <span className="ml-2 text-xs font-medium text-amber-600 dark:text-amber-400">— submitted, not approved</span>
                    : (missingDatesModal.unapproved !== undefined && <span className="ml-2 text-xs text-slate-400">— TS missing</span>)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-slate-500">No missing dates recorded.</p>
          )}
        </div>
      </Modal>

      <Modal
        isOpen={showConfigModal}
        onClose={() => setShowConfigModal(false)}
        title="Configure Payroll Generation"
        subtitle="Select the month and year for payroll generation"
        size="sm"
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setShowConfigModal(false)}>Cancel</Button>
            <Button icon={<Play size={14} />} onClick={() => {
              setShowConfigModal(false);
              setShowPreGenModal(true);
            }}>
              Preview & Validate
            </Button>
          </div>
        }
      >
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Select
            label="Month"
            value={String(genMonth)}
            onChange={e => setGenMonth(Number(e.target.value))}
            options={monthOptions}
          />
          <Select
            label="Year"
            value={String(genYear)}
            onChange={e => setGenYear(Number(e.target.value))}
            options={yearOptions}
          />
          <Select
            label="Employee"
            value={selectedEmployeeId}
            onChange={e => setSelectedEmployeeId(e.target.value)}
            options={[{ value: '', label: 'All Employees' }, ...employees.map(emp => ({ value: emp.id, label: emp.name }))]}
          />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">
          <Select
            label="Calculation Type"
            value={calculationType}
            onChange={e => setCalculationType(e.target.value as any)}
            options={[
              { value: 'monthly', label: 'Monthly (Default)' },
              { value: 'custom', label: 'Custom Days' },
              { value: 'working_days', label: 'Working Days (Excl. Sundays)' },
            ]}
          />
          {calculationType === 'custom' && (
            <div>
              <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Number of Days</label>
              <input
                type="number"
                value={customDaysInput}
                onChange={e => setCustomDaysInput(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                min="1"
                max="31"
              />
            </div>
          )}
        </div>
        <div className="mt-4 p-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg">
          <p className="text-blue-700 dark:text-blue-300 text-xs">
            Payroll will be calculated based on base salary, leave deductions, timesheet data, PF, ESI, and applicable taxes.
          </p>
        </div>
      </Modal>

      <PreGenerationAnalysisModal
        isOpen={showPreGenModal}
        onClose={() => setShowPreGenModal(false)}
        onConfirm={handleConfirmGenerate}
        month={genMonth}
        year={genYear}
        employeeIds={selectedEmployeeId ? [selectedEmployeeId] : employees.map(e => e.id)}
        fullPage
      />

      <Modal
        isOpen={showRegenReasonModal}
        onClose={() => { if (!regenSubmitting) { setShowRegenReasonModal(false); setPendingGenerateData(null); setRegenReasonInput(''); } }}
        title="Regenerate Payroll"
        subtitle={`${getMonthName(genMonth)} ${genYear} already has a generated payroll`}
        size="sm"
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => { setShowRegenReasonModal(false); setPendingGenerateData(null); setRegenReasonInput(''); }} disabled={regenSubmitting}>
              Cancel
            </Button>
            <Button icon={<Play size={14} />} onClick={submitRegenReasonAndGenerate} disabled={regenSubmitting || !regenReasonInput.trim()}>
              {regenSubmitting ? 'Generating...' : 'Confirm & Generate'}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-slate-600 dark:text-slate-300 mb-3">
          A payroll for <b>{getMonthName(genMonth)} {genYear}</b> has already been generated. Please enter a reason for regenerating it. This will be saved as a new version.
        </p>
        <label className="block text-xs font-medium text-slate-500 dark:text-slate-400 mb-1">Reason for regenerating</label>
        <textarea
          value={regenReasonInput}
          onChange={e => setRegenReasonInput(e.target.value)}
          rows={3}
          placeholder="e.g. Corrected attendance data after payroll was first generated"
          className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
        />
      </Modal>

      <Modal
        isOpen={showPaidBalanceChoiceModal}
        onClose={() => {
          if (!regenSubmitting) {
            setShowPaidBalanceChoiceModal(false);
            setPendingGenerateData(null);
            setRegenReasonInput('');
          }
        }}
        title="Choose payroll version amount"
        subtitle={`${getMonthName(genMonth)} ${genYear} has a Paid version`}
        size="md"
      >
        <p className="text-sm text-slate-600 dark:text-slate-300 mb-4">
          Recalculate using the latest attendance, timesheet, punch, leave, OD, and deduction data. Choose whether to subtract amounts from earlier Paid versions.
        </p>
        <div className="grid gap-3">
          <button
            type="button"
            onClick={() => submitPaidBalanceChoice('full')}
            disabled={regenSubmitting}
            className="text-left p-4 rounded-lg border border-slate-200 dark:border-slate-600 hover:border-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-50"
          >
            <span className="block font-semibold text-slate-800 dark:text-white">Generate Full Payroll</span>
            <span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">
              Generate the full recalculated salary without subtracting previous payments.
            </span>
          </button>
          <button
            type="button"
            onClick={() => submitPaidBalanceChoice('balance')}
            disabled={regenSubmitting}
            className="text-left p-4 rounded-lg border border-emerald-200 dark:border-emerald-800 hover:border-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 disabled:opacity-50"
          >
            <span className="block font-semibold text-emerald-800 dark:text-emerald-300">Generate Only Balance</span>
            <span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">
              Subtract the amount in each employee’s latest previous Paid version only. A zero balance stays at ₹0; prior overpayments are shown as adjustments.
            </span>
          </button>
        </div>
        {regenSubmitting && <p className="mt-3 text-xs text-slate-500">Generating payroll...</p>}
      </Modal>

      {pastAnalysisPayroll && (
        <PreGenerationAnalysisModal
          isOpen={showPastAnalysisModal}
          onClose={() => setShowPastAnalysisModal(false)}
          onConfirm={() => { }}
          month={pastAnalysisPayroll.month}
          year={pastAnalysisPayroll.year}
          employeeIds={pastAnalysisEmpIds}
          viewOnly={true}
          fullPage
        />
      )}

      <Modal
        isOpen={!!employeeReportItem}
        onClose={() => setEmployeeReportItem(null)}
        title={`Download salary statement${employeeReportItem?.employee?.name ? ` — ${employeeReportItem.employee.name}` : ''}`}
        size="sm"
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setEmployeeReportItem(null)}>Cancel</Button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            disabled={!selectedPayroll || !employeeReportItem}
            onClick={() => selectedPayroll && employeeReportItem && downloadEmployeeSalaryReport(selectedPayroll, employeeReportItem, 'pdf')}
            className="flex flex-col items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 p-5 text-slate-700 dark:text-slate-200 hover:border-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/20 disabled:opacity-50"
          >
            <FileText size={22} className="text-red-600" />
            <span className="text-sm font-medium">Download PDF</span>
          </button>
          <button
            type="button"
            disabled={!selectedPayroll || !employeeReportItem}
            onClick={() => selectedPayroll && employeeReportItem && downloadEmployeeSalaryReport(selectedPayroll, employeeReportItem, 'excel')}
            className="flex flex-col items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 p-5 text-slate-700 dark:text-slate-200 hover:border-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/20 disabled:opacity-50"
          >
            <FileSpreadsheet size={22} className="text-emerald-600" />
            <span className="text-sm font-medium">Download Excel</span>
          </button>
        </div>
      </Modal>

      <Modal
        isOpen={!!editingItem}
        onClose={() => setEditingItem(null)}
        title={`Adjust Payroll: ${editingItem?.employee?.name}`}
        size="md"
        footer={
          <div className="flex justify-end gap-3">
            <Button variant="outline" onClick={() => setEditingItem(null)}>Cancel</Button>
            <Button onClick={updatePayrollItem}>Update Salary</Button>
          </div>
        }
      >
        <div className="space-y-4 py-2">
          <div className="p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg mb-4">
            <p className="text-amber-800 dark:text-amber-300 text-xs">
              <strong>Note:</strong> Updating these values will automatically recalculate the employee's Net Salary.
            </p>
          </div>

          <div className="p-3 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg">
            <label className="block text-sm font-medium text-slate-500 dark:text-slate-400 mb-1">Advance Deduction (₹)</label>
            <div className="flex items-center gap-2">
              <span className="flex-1 px-3 py-2 bg-slate-100 dark:bg-slate-700 border border-slate-200 dark:border-slate-600 rounded-md text-sm font-semibold text-slate-700 dark:text-slate-200">
                {formatCurrency(editingItem?.advance_deduction || 0)}
              </span>
              <span className="text-xs text-slate-400 italic">Auto-fetched from Advance Management</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Sunday / OD Work Days</label>
              <input
                type="number"
                value={sundayInput}
                onChange={(e) => setSundayInput(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="0"
                min="0"
                step="0.5"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Bonus (₹)</label>
              <input
                type="number"
                value={bonusInput}
                onChange={(e) => setBonusInput(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="0"
                min="0"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">Previous Month Balance (₹)</label>
              <input
                type="number"
                value={previousMonthBalanceInput}
                onChange={(e) => setPreviousMonthBalanceInput(e.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                placeholder="0"
                min="0"
              />
              <p className="text-xs text-slate-400 italic mt-1">Any leftover salary balance owed from last month — added on top of this month's salary and shown separately on the payslip.</p>
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function PayrollBreakdown({ items, loading, onEdit, onDownloadEmployee, month, year, payrollId, onStatusChange, locked = false }: { items: PayrollItemWithEmployee[]; loading: boolean; onEdit?: (item: any) => void; onDownloadEmployee?: (item: PayrollItemWithEmployee) => void; month?: number; year?: number; payrollId?: string; onStatusChange?: () => void; locked?: boolean }) {
  const { showToast } = useToast();
  const [showDetails, setShowDetails] = useState(false);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [salarySlipModal, setSalarySlipModal] = useState<PayrollItemWithEmployee | null>(null);
  const [missingPunchDetailsModal, setMissingPunchDetailsModal] = useState<PayrollItemWithEmployee | null>(null);
  const [showHoldModalItemId, setShowHoldModalItemId] = useState<string | null>(null);
  const [holdReasonText, setHoldReasonText] = useState('');
  const [holdingSalary, setHoldingSalary] = useState(false);
  const [releasingItemId, setReleasingItemId] = useState<string | null>(null);
  const [exceptionModalItem, setExceptionModalItem] = useState<PayrollItemWithEmployee | null>(null);
  const [exceptionType, setExceptionType] = useState<'full' | 'partial'>('full');
  const [exceptionDaysInput, setExceptionDaysInput] = useState('');
  const [exceptionNoteInput, setExceptionNoteInput] = useState('');
  const [savingException, setSavingException] = useState(false);
  const [missingPunchExceptionModalItem, setMissingPunchExceptionModalItem] = useState<PayrollItemWithEmployee | null>(null);
  const [missingPunchExceptionSelectedDates, setMissingPunchExceptionSelectedDates] = useState<Set<string>>(new Set());
  const [missingPunchExceptionNoteInput, setMissingPunchExceptionNoteInput] = useState('');
  const [savingMissingPunchException, setSavingMissingPunchException] = useState(false);

  function openExceptionModal(item: PayrollItemWithEmployee) {
    if (locked) {
      showToast('error', 'This payroll is locked. Unlock it before changing exceptions.');
      return;
    }
    const currentType = ((item as any).timesheet_exception_type as string) || 'none';
    setExceptionType(currentType === 'partial' ? 'partial' : 'full');
    setExceptionDaysInput(currentType === 'partial' ? String((item as any).timesheet_exception_days || '') : '');
    setExceptionNoteInput((item as any).timesheet_exception_note || '');
    setExceptionModalItem(item);
  }

  async function saveTimesheetException() {
    if (!exceptionModalItem) return;
    const missingDays = safeNumber(exceptionModalItem.missing_timesheets, 0);

    if (exceptionType === 'partial') {
      const days = parseFloat(exceptionDaysInput);
      if (!exceptionDaysInput || isNaN(days) || days <= 0) {
        showToast('error', 'Enter a valid number of exception days');
        return;
      }
      if (days > missingDays) {
        showToast('error', `Exception days can't exceed the missing days (${missingDays})`);
        return;
      }
    }

    setSavingException(true);
    try {
      const response = await fetch(`/api/payroll-items/${exceptionModalItem.id}/timesheet-exception`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          exception_type: exceptionType,
          exception_days: exceptionType === 'partial' ? parseFloat(exceptionDaysInput) : 0,
          note: exceptionNoteInput,
          // Pass the missing-days count currently shown on screen — the stored
          // DB value only updates on "Refresh External Data" and can be stale.
          missing_timesheets: missingDays,
          missing_dates: exceptionModalItem.missing_dates || [],
          missing_punch_dates: exceptionModalItem.missing_punch_dates || [],
          sandwich_deduction_amount: safeNumber((exceptionModalItem as any).sandwich_deduction_amount, 0),
        }),
      });
      if (!response.ok) {
        const errBody = await response.json().catch(() => ({} as any));
        throw new Error(errBody?.error || 'Failed to save exception');
      }
      showToast('success', 'Timesheet exception saved — deduction recalculated');
      setExceptionModalItem(null);
      onStatusChange?.();
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to save timesheet exception');
    }
    setSavingException(false);
  }

  async function removeTimesheetException(item: PayrollItemWithEmployee) {
    setSavingException(true);
    try {
      const response = await fetch(`/api/payroll-items/${item.id}/timesheet-exception`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          exception_type: 'none',
          exception_days: 0,
          note: '',
          missing_timesheets: safeNumber(item.missing_timesheets, 0),
          missing_dates: item.missing_dates || [],
          missing_punch_dates: item.missing_punch_dates || [],
          sandwich_deduction_amount: safeNumber((item as any).sandwich_deduction_amount, 0),
        }),
      });
      if (!response.ok) throw new Error('Failed to remove exception');
      showToast('success', 'Timesheet exception removed');
      setExceptionModalItem(null);
      onStatusChange?.();
    } catch (err) {
      showToast('error', 'Failed to remove timesheet exception');
    }
    setSavingException(false);
  }

  // --- Missing Punch Exception (per-date checkboxes) ---
  function openMissingPunchExceptionModal(item: PayrollItemWithEmployee) {
    if (locked) {
      showToast('error', 'This payroll is locked. Unlock it before changing exceptions.');
      return;
    }
    const alreadyExcepted: string[] = (item as any).missing_punch_exception_dates || [];
    setMissingPunchExceptionSelectedDates(new Set(alreadyExcepted));
    setMissingPunchExceptionNoteInput((item as any).missing_punch_exception_note || '');
    setMissingPunchExceptionModalItem(item);
  }

  function toggleMissingPunchExceptionDate(date: string) {
    setMissingPunchExceptionSelectedDates(prev => {
      const next = new Set(prev);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
  }

  function setAllMissingPunchExceptionDates(select: boolean) {
    if (!missingPunchExceptionModalItem) return;
    const allDates: string[] = (missingPunchExceptionModalItem as any).missing_punch_dates || [];
    setMissingPunchExceptionSelectedDates(select ? new Set(allDates) : new Set());
  }

  async function saveMissingPunchException() {
    if (!missingPunchExceptionModalItem) return;
    const allDates: string[] = (missingPunchExceptionModalItem as any).missing_punch_dates || [];
    setSavingMissingPunchException(true);
    try {
      const response = await fetch(`/api/payroll-items/${missingPunchExceptionModalItem.id}/missing-punch-exception`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          excepted_dates: Array.from(missingPunchExceptionSelectedDates),
          note: missingPunchExceptionNoteInput,
          // Pass the missing-punch dates currently shown on screen — the stored
          // DB value only updates on "Refresh External Data" and can be stale.
          missing_punch_dates: allDates,
          missing_dates: missingPunchExceptionModalItem.missing_dates || [],
          missing_timesheets: safeNumber(missingPunchExceptionModalItem.missing_timesheets, 0),
          sandwich_deduction_amount: safeNumber((missingPunchExceptionModalItem as any).sandwich_deduction_amount, 0),
        }),
      });
      if (!response.ok) {
        const errBody = await response.json().catch(() => ({} as any));
        throw new Error(errBody?.error || 'Failed to save exception');
      }
      showToast('success', 'Missing punch exception saved — deduction recalculated');
      setMissingPunchExceptionModalItem(null);
      onStatusChange?.();
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to save missing punch exception');
    }
    setSavingMissingPunchException(false);
  }

  async function removeMissingPunchException(item: PayrollItemWithEmployee) {
    setSavingMissingPunchException(true);
    try {
      const response = await fetch(`/api/payroll-items/${item.id}/missing-punch-exception`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          excepted_dates: [],
          note: '',
          missing_punch_dates: item.missing_punch_dates || [],
          missing_dates: item.missing_dates || [],
          missing_timesheets: safeNumber(item.missing_timesheets, 0),
          sandwich_deduction_amount: safeNumber((item as any).sandwich_deduction_amount, 0),
        }),
      });
      if (!response.ok) throw new Error('Failed to remove exception');
      showToast('success', 'Missing punch exception removed');
      setMissingPunchExceptionModalItem(null);
      onStatusChange?.();
    } catch (err) {
      showToast('error', 'Failed to remove missing punch exception');
    }
    setSavingMissingPunchException(false);
  }

  async function submitHoldSalary() {
    if (!showHoldModalItemId || !holdReasonText.trim() || !month || !year) return;
    const item = items.find(i => i.id === showHoldModalItemId);
    if (!item) return;
    setHoldingSalary(true);
    try {
      const res = await fetch('/api/payroll-processing/hold', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeId: item.employee_id || item.employee?.id,
          payrollId,
          month,
          year,
          reason: holdReasonText
        })
      });
      if (res.ok) {
        showToast('success', 'Salary put on hold');
        setShowHoldModalItemId(null);
        setHoldReasonText('');
        onStatusChange?.();
      } else {
        const d = await res.json().catch(() => ({} as any));
        showToast('error', d.error || 'Failed to hold salary');
      }
    } catch (e) {
      showToast('error', 'Communication error');
    }
    setHoldingSalary(false);
  }

  async function releaseSalary(item: PayrollItemWithEmployee) {
    if (!month || !year) return;
    setReleasingItemId(item.id);
    try {
      const res = await fetch('/api/payroll-processing/release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeId: item.employee_id || item.employee?.id, payrollId, month, year })
      });
      if (res.ok) {
        showToast('success', 'Salary released');
        onStatusChange?.();
      } else {
        showToast('error', 'Failed to release salary');
      }
    } catch (e) {
      showToast('error', 'Failed to release salary');
    }
    setReleasingItemId(null);
  }

  if (loading) return <div className="p-3"><TableSkeleton rows={2} cols={8} /></div>;

  const fmt = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });

  // Alphabetical by employee name — keep this as the single source of row order.
  const sortedItems = [...items].sort((a, b) =>
    (a.employee?.name || '').localeCompare(b.employee?.name || '', undefined, { sensitivity: 'base' })
  );

  return (
    <div className={isFullScreen ? "fixed inset-0 z-50 bg-white dark:bg-slate-900 p-4 sm:p-6 flex flex-col min-w-0 min-h-0" : "min-w-0"}>
      <div className="flex items-center justify-between mb-3 flex-shrink-0">
        <p className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">Salary Breakdown</p>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setIsFullScreen(v => !v)}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border font-medium bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700/50 transition-colors"
          >
            {isFullScreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            {isFullScreen ? 'Exit Full Screen' : 'Full Screen'}
          </button>
          <button
            onClick={() => setShowDetails(v => !v)}
            className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border font-medium transition-colors ${showDetails
              ? 'bg-indigo-600 text-white border-indigo-600'
              : 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 border-indigo-300 dark:border-indigo-700 hover:bg-indigo-50 dark:hover:bg-indigo-900/30'
              }`}
          >
            <Info size={12} />
            {showDetails ? 'Hide Date Details' : 'Show Excluded Dates'}
          </button>
        </div>
      </div>
      <div className="mb-3 text-xs text-slate-500 dark:text-slate-400 flex-shrink-0">
        Leave taken and missing or unsubmitted timesheets are deducted from the employee salary in the payroll calculation.
      </div>
      {/* Scroll area is intentionally bounded (max-h in normal mode, flex-1 in full screen) and
          given min-w-0/max-w-full so the wide table's overflow is captured HERE via overflow-auto
          instead of leaking out and making the whole page scroll — that leak is what was breaking
          the sticky header (it was sticking relative to the page, not this box) and causing the
          "floating" header artifact. border-separate (instead of border-collapse) is used because
          sticky cells combined with collapsed borders render incorrectly in Chromium/WebKit. */}
      <div className={`w-full max-w-full min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 overflow-auto overscroll-contain shadow-sm ${isFullScreen ? 'flex-1 min-h-0' : 'max-h-[65vh]'}`}>
        <table className="w-full text-xs border-separate border-spacing-0">
          <thead>
            <tr>
              {['Employee', 'Mode', 'Days', 'Monthly Sal.', 'Leave Taken', 'Leave Ded.', 'Missing TS', 'TS Ded.', 'Missing Punch', 'Punch Ded.', 'Sandwich', 'Sandwich Ded.', 'Permissions', 'Perm. Ded.', 'Hourly Short', 'Hourly Ded.', 'Holidays', 'Advance', 'Sunday', 'PF', 'ESI', 'Tax', 'Bonus', 'Prev. Bal.', 'Net Salary', 'Status', ''].map((h, i) => (
                <th
                  key={h}
                  className={`py-2.5 px-3 text-left font-semibold text-[10.5px] uppercase tracking-wide text-slate-500 dark:text-slate-300 whitespace-nowrap bg-slate-100 dark:bg-slate-800 border-b-2 border-slate-300 dark:border-slate-600 border-r border-slate-200 dark:border-slate-700 sticky top-0 ${i === 0 ? 'left-0 z-20 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)]' : 'z-10'
                    }`}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sortedItems.map((item, idx) => {
              const excluded: string[] = (item as any).timesheet_excluded_dates || [];
              const holidayDates: string[] = (item as any).holiday_dates || [];
              const leaveDates: string[] = (item as any).leave_dates || [];
              const odDates: string[] = (item as any).od_dates || [];
              const uncoveredCompOffDates: string[] = (item as any).uncovered_comp_off_dates || [];
              const finalMissingDates: string[] = (item as any).missing_dates || [];
              const halfDayAttendanceDetails: { date: string; hours: number; deduction_days: number }[] =
                (item as any).half_day_attendance_details || [];
              const halfDayAttendanceDetailsAvailable =
                (item as any).half_day_attendance_details_available === true;
              const isOD = (item as any).leave_type === 'OD' || (odDates.length > 0 && item.unpaid_leaves === 0 && uncoveredCompOffDates.length === 0);
              const isExpanded = expandedItemId === item.id;
              const autoExcludedSundays = getAutoExcludedSundays(item, month, year, holidayDates);

              // Solid (non-transparent) row backgrounds — required for the frozen first column.
              // A translucent bg (e.g. slate-50/60) lets the columns scrolled underneath show
              // through the "sticky" column, which is what caused the garbled/overlapping text.
              const rowBg = idx % 2 === 1 ? 'bg-slate-50 dark:bg-slate-800' : 'bg-white dark:bg-slate-900';
              const rowHoverBg = idx % 2 === 1 ? 'hover:bg-indigo-50 dark:hover:bg-indigo-900/40' : 'hover:bg-indigo-50 dark:hover:bg-indigo-900/30';

              return (
                <React.Fragment key={item.id}>
                  <tr className={`group border-b border-slate-200 dark:border-slate-700/40 transition-colors ${rowBg} ${rowHoverBg}`}>
                    <td className={`py-2 px-3 sticky left-0 z-10 border-r border-b border-slate-200 dark:border-slate-800 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.08)] ${rowBg} ${rowHoverBg}`}>
                      <div className="flex items-center gap-2">
                        <div>
                          <div className="font-medium text-slate-700 dark:text-slate-200">{item.employee?.name}</div>
                          <div className="text-[10px] text-slate-400">CTC: {formatCurrency(item.employee?.ctc || 0)}</div>
                        </div>
                        <button onClick={() => setSalarySlipModal(item)} className="ml-auto p-1 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded transition-colors" title="View Full Salary Details">
                          <FileText size={14} />
                        </button>
                        {onDownloadEmployee && (
                          <button
                            onClick={() => onDownloadEmployee(item)}
                            className="p-1 text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 rounded transition-colors"
                            title="Download employee salary statement"
                            aria-label={`Download salary statement for ${item.employee?.name || 'employee'}`}
                          >
                            <Download size={14} />
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <Badge variant={item.calculation_type === 'monthly' ? 'neutral' : 'info'} size="sm" className="capitalize">
                        {item.calculation_type || 'monthly'}
                      </Badge>
                      {isMidMonthJoinerItem(item, month, year) && (
                        <div
                          className="text-[10px] text-indigo-600 dark:text-indigo-400 font-medium mt-0.5"
                          title={`Joined ${item.employee?.joining_date} — salary prorated from that date`}
                        >
                          New joiner
                        </div>
                      )}
                      {isMidMonthLeaverItem(item, month, year) && (
                        <div
                          className="text-[10px] text-amber-600 dark:text-amber-400 font-medium mt-0.5"
                          title={`Relieved ${item.employee?.relieving_date} — salary prorated till that date`}
                        >
                          Relieved
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-3 text-slate-600 dark:text-slate-300 font-medium border-r border-b border-slate-100 dark:border-slate-800">
                      {item.calculation_days || (item.working_days || 26)}d
                    </td>
                    <td className="py-2 px-3 text-slate-600 dark:text-slate-300 border-r border-b border-slate-100 dark:border-slate-800">{formatCurrency(item.monthly_salary)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <div>{(item as any).total_leaves ?? item.unpaid_leaves} day{((item as any).total_leaves ?? item.unpaid_leaves) === 1 ? '' : 's'}</div>
                      {((item as any).paid_leaves || 0) > 0 && (
                        <div className="text-[10px] text-green-600 dark:text-green-400 font-medium mt-0.5">
                          {(item as any).paid_leaves}d covered by PA/SLA balance (no deduction)
                        </div>
                      )}
                      {item.unpaid_leaves > 0 && (
                        <div className="text-[10px] text-red-500 dark:text-red-400 font-medium mt-0.5">
                          {item.unpaid_leaves}d unpaid
                        </div>
                      )}
                      {odDates.length > 0 && (
                        <div className="text-[10px] text-purple-600 dark:text-purple-400 font-medium mt-0.5">
                          +{odDates.length}d OD (no deduction)
                        </div>
                      )}
                      {uncoveredCompOffDates.length > 0 && (
                        <div className="text-[10px] text-amber-600 dark:text-amber-500 font-medium mt-0.5 leading-tight">
                          ({uncoveredCompOffDates.length}d unpaid: no comp-off bal)
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      {isOD
                        ? <span className="text-purple-600 dark:text-purple-400 font-medium">₹0 (OD)</span>
                        : <span className="text-red-500">-{formatCurrency(item.leave_deduction)}</span>
                      }
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <div className="flex items-center gap-1">
                        <span className="text-slate-600 dark:text-slate-300">{item.missing_timesheets} day{item.missing_timesheets === 1 ? '' : 's'}</span>
                        {showDetails && (
                          <button
                            onClick={() => setExpandedItemId(isExpanded ? null : item.id)}
                            className={`transition-colors ${excluded.length > 0 ? 'text-amber-500 hover:text-amber-700' : 'text-slate-400 hover:text-slate-600'}`}
                            title={excluded.length > 0 ? `${excluded.length} date(s) excluded from TS deduction` : 'View date breakdown'}
                          >
                            <Info size={11} />
                          </button>
                        )}
                        <button
                          onClick={() => openExceptionModal(item)}
                          className={`transition-colors ${((item as any).timesheet_exception_type === 'full' || (item as any).timesheet_exception_type === 'partial') ? 'text-emerald-600 hover:text-emerald-800' : 'text-slate-600 hover:text-slate-800'}`}
                          title="Give timesheet exception (no deduction for excepted days)"
                        >
                          <ShieldCheck size={14} />
                        </button>
                      </div>
                      {showDetails && autoExcludedSundays.length > 0 && (
                        <div className="text-[10px] text-sky-600 dark:text-sky-400 mt-0.5" title={autoExcludedSundays.map(fmt).join(', ')}>
                          {autoExcludedSundays.length} Sunday{autoExcludedSundays.length === 1 ? '' : 's'} auto-excluded (paid, no TS required)
                        </div>
                      )}
                      {showDetails && excluded.length > 0 && (
                        <div className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">
                          {excluded.length} excluded ✓
                        </div>
                      )}
                      {(item as any).timesheet_exception_type === 'full' && (
                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5 font-medium">
                          ✓ Full exception
                        </div>
                      )}
                      {(item as any).timesheet_exception_type === 'partial' && getTimesheetExceptionDaysApplied(item) > 0 && (
                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5 font-medium">
                          ✓ {getTimesheetExceptionDaysApplied(item)}d excepted
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(getTimesheetDeduction(item))}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <div className="flex flex-col">
                        <div className="flex items-center gap-1.5">
                          <span className={(item as any).missing_punches > 0 ? 'text-orange-600 dark:text-orange-400 font-semibold' : 'text-slate-600 dark:text-slate-300'}>
                            {((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length} day{(((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length) === 1 ? '' : 's'}
                          </span>
                          {(((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length > 0) && (
                            <button onClick={() => setMissingPunchDetailsModal(item)} className="p-0.5 text-slate-400 hover:text-indigo-600 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors" title="View breakdown">
                              <Info size={13} />
                            </button>
                          )}
                          <button
                            onClick={() => openMissingPunchExceptionModal(item)}
                            className={`transition-colors ${getMissingPunchExceptionDates(item).length > 0 ? 'text-emerald-600 hover:text-emerald-800' : 'text-slate-600 hover:text-slate-800'}`}
                            title="Give missing punch exception (no deduction for selected days)"
                          >
                            <ShieldCheck size={14} />
                          </button>
                        </div>
                        {(() => {
                          const incompleteDates = (item as any).incomplete_punch_dates || [];
                          const coveredDates = (item as any).covered_by_leave_dates || [];
                          const odDates = (item as any).od_dates || [];
                          const halfDayDates = (item as any).half_day_leave_dates || [];
                          const odCovered = coveredDates.filter((d: string) => odDates.includes(d)).length;
                          const normalCovered = coveredDates.length - odCovered;

                          if (coveredDates.length === 0 && incompleteDates.length === 0 && halfDayDates.length === 0) return null;

                          return (
                            <div className="text-[9px] mt-0.5 whitespace-nowrap">
                              {incompleteDates.length > 0 && <div className="text-amber-600 dark:text-amber-400 font-semibold mb-0.5">⚠️ {incompleteDates.length} incomplete</div>}
                              {odCovered > 0 && <div className="text-green-600 dark:text-green-400">{odCovered} approved OD no deduction</div>}
                              {normalCovered > 0 && <div className="text-green-600 dark:text-green-400">{normalCovered} covered by leave</div>}
                            </div>
                          );
                        })()}
                        {getMissingPunchExceptionDates(item).length > 0 && (
                          <div className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5 font-medium">
                            ✓ {getMissingPunchExceptionDates(item).length}d excepted
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(getMissingPunchDeduction(item))}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <div className="flex flex-col">
                        <span className={(item as any).sandwich_deducted_days > 0 ? 'text-orange-600 dark:text-orange-400 font-semibold' : 'text-slate-600 dark:text-slate-300'}>
                          {(item as any).sandwich_deducted_days || 0} day{(item as any).sandwich_deducted_days === 1 ? '' : 's'}
                        </span>
                      </div>
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency((item as any).sandwich_deduction_amount || 0)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 font-medium text-slate-700 dark:text-slate-300">{item.permission_hours || 0}h</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(item.permission_deduction || 0)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 font-medium text-slate-700 dark:text-slate-300">{(item as any).hourly_short_hours || 0}h</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency((item as any).hourly_deduction || 0)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      <Badge variant="info" size="sm">{item.holiday_count || 0}d</Badge>
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(item.advance_deduction || 0)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-green-500">+{item.sunday_work_days || 0}d</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(item.pf_deduction)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(item.esi_deduction)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-red-500">-{formatCurrency(item.tax_deduction)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-emerald-600 dark:text-emerald-400">+{formatCurrency(item.bonus)}</td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 text-blue-600 dark:text-blue-400">
                      {(item as any).previous_month_balance > 0 ? `+${formatCurrency((item as any).previous_month_balance)}` : '—'}
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800 font-bold text-slate-800 dark:text-white">
                      {formatCurrency(getNetSalary(item, month, year))}
                      {item.paid_balance_adjustment_applied && (
                        <div className="mt-1 text-[10px] font-normal text-slate-500 dark:text-slate-400 whitespace-nowrap">
                          <div>Recalculated: {formatCurrency(safeNumber(item.paid_balance_recalculated_total))}</div>
                          <div>
                            Already paid{item.paid_balance_previous_version ? ` (V${item.paid_balance_previous_version})` : ''}: -{formatCurrency(safeNumber(item.paid_balance_previous_amount))}
                          </div>
                          {safeNumber(item.paid_balance_previous_advance_repayment) > 0 && (
                            <div>
                              Advance repayment already settled: -{formatCurrency(safeNumber(item.paid_balance_previous_advance_repayment))}
                            </div>
                          )}
                          {safeNumber(item.paid_balance_overpayment) > 0 && (
                            <div className="text-amber-600 dark:text-amber-400">
                              Overpayment adjustment: {formatCurrency(safeNumber(item.paid_balance_overpayment))}
                            </div>
                          )}
                          <div className="font-semibold text-emerald-700 dark:text-emerald-400">
                            Balance payable: {formatCurrency(getNetSalary(item, month, year))}
                          </div>
                        </div>
                      )}
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      {(item as any).payslip_status === 'held' ? (
                        <div className="flex flex-col gap-1">
                          <Badge variant="warning" size="sm">On Hold</Badge>
                          {(item as any).payslip_hold_reason && (
                            <span className="text-[10px] text-amber-600 dark:text-amber-400 italic max-w-[140px] truncate" title={(item as any).payslip_hold_reason}>
                              "{(item as any).payslip_hold_reason}"
                            </span>
                          )}
                          <button
                            onClick={() => releaseSalary(item)}
                            disabled={releasingItemId === item.id}
                            className="flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded border border-emerald-300 text-emerald-600 hover:bg-emerald-50 dark:border-emerald-700 dark:text-emerald-400 dark:hover:bg-emerald-900/30 disabled:opacity-50"
                          >
                            <Play size={10} /> {releasingItemId === item.id ? 'Releasing...' : 'Release'}
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setShowHoldModalItemId(item.id)}
                          className="flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded border border-amber-300 text-amber-600 hover:bg-amber-50 dark:border-amber-700 dark:text-amber-400 dark:hover:bg-amber-900/30"
                          title="Hold this employee's salary and notify them by email"
                        >
                          <AlertTriangle size={10} /> Hold Salary
                        </button>
                      )}
                    </td>
                    <td className="py-2 px-3 border-r border-b border-slate-100 dark:border-slate-800">
                      {onEdit && (
                        <button
                          onClick={() => onEdit(item)}
                          className="p-1 text-blue-600 hover:bg-blue-50 rounded"
                          title="Edit adjustments"
                        >
                          <Edit2 size={12} />
                        </button>
                      )}
                    </td>
                  </tr>

                  {showDetails && isExpanded && (
                    <tr className="bg-indigo-50/70 dark:bg-indigo-900/20 border-b border-slate-200 dark:border-slate-700">
                      <td colSpan={23} className="px-4 py-3">
                        <div className="flex items-center justify-between mb-3">
                          <p className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">📊 Date Breakdown — {item.employee?.name}</p>
                          <button onClick={() => setExpandedItemId(null)} className="text-slate-400 hover:text-slate-600"><X size={12} /></button>
                        </div>
                        <div className="grid grid-cols-2 md:grid-cols-6 gap-3 text-[11px]">
                          <div className="bg-white dark:bg-slate-800 p-2 rounded border border-slate-200 dark:border-slate-700">
                            <p className="font-semibold text-slate-600 dark:text-slate-300 mb-1">📅 Approved Leaves ({leaveDates.length} dates)</p>
                            {leaveDates.length > 0
                              ? leaveDates.map((d: string) => (
                                <div key={d} className="flex items-center gap-1 text-slate-600 dark:text-slate-300">
                                  <span>{fmt(d)}</span>
                                  {odDates.includes(d) && <span className="text-[9px] bg-purple-100 text-purple-700 px-1 rounded">OD</span>}
                                </div>
                              ))
                              : <div className="text-slate-400 italic">None</div>
                            }
                          </div>
                          <div className="bg-amber-50 dark:bg-amber-900/20 p-2 rounded border border-amber-200 dark:border-amber-800">
                            <p className="font-semibold text-amber-700 dark:text-amber-300 mb-1">
                              Half-day attendance ({halfDayAttendanceDetailsAvailable ? halfDayAttendanceDetails.length : '—'} dates)
                            </p>
                            <p className="text-[9px] text-slate-500 dark:text-slate-400 mb-1">
                              Each listed day is a flat 0.5-day deduction included in Leave Ded., not Hourly Ded.
                            </p>
                            {halfDayAttendanceDetails.map(detail => (
                              <div key={detail.date} className="text-amber-800 dark:text-amber-200">
                                {fmt(detail.date)} — {detail.hours.toFixed(1)}h worked; {detail.deduction_days} day deducted
                              </div>
                            ))}
                            {halfDayAttendanceDetailsAvailable && halfDayAttendanceDetails.length === 0 && (
                              <div className="text-slate-400 italic">None</div>
                            )}
                            {!halfDayAttendanceDetailsAvailable && (
                              <div className="text-slate-400 italic">Details unavailable</div>
                            )}
                            {halfDayAttendanceDetails.length > 0 && (
                              <div className="mt-1 font-medium text-amber-700 dark:text-amber-300">
                                Total: {halfDayAttendanceDetails.reduce((sum, detail) => sum + detail.deduction_days, 0)} days
                              </div>
                            )}
                          </div>
                          <div className="bg-white dark:bg-slate-800 p-2 rounded border border-slate-200 dark:border-slate-700">
                            <p className="font-semibold text-amber-600 dark:text-amber-400 mb-1">🚫 Excluded TS ({excluded.length} dates)</p>
                            <p className="text-[9px] text-slate-400 mb-1">Leave = Missing TS → no TS deduction</p>
                            {excluded.length > 0
                              ? excluded.map(d => <div key={d} className="text-amber-700 dark:text-amber-300">{fmt(d)} ✓</div>)
                              : <div className="text-slate-400 italic">None</div>
                            }
                          </div>
                          <div className="bg-white dark:bg-slate-800 p-2 rounded border border-slate-200 dark:border-slate-700">
                            <p className="font-semibold text-blue-600 dark:text-blue-400 mb-1">🏖 Holidays ({holidayDates.length} dates)</p>
                            {holidayDates.length > 0
                              ? holidayDates.map(d => <div key={d} className="text-blue-700 dark:text-blue-300">{fmt(d)}</div>)
                              : <div className="text-slate-400 italic">None / Not applicable</div>
                            }
                          </div>
                          <div className="bg-sky-50 dark:bg-sky-900/20 p-2 rounded border border-sky-200 dark:border-sky-800">
                            <p className="font-semibold text-sky-600 dark:text-sky-400 mb-1">🗓️ Sundays Auto-Excluded ({autoExcludedSundays.length} dates)</p>
                            <p className="text-[9px] text-slate-400 mb-1">Paid via DAYS, but no timesheet is required on a weekly off</p>
                            {autoExcludedSundays.length > 0
                              ? autoExcludedSundays.map(d => <div key={d} className="text-sky-700 dark:text-sky-300">{fmt(d)}</div>)
                              : <div className="text-slate-400 italic">None in this period</div>
                            }
                          </div>
                          {odDates.length > 0 && (
                            <div className="bg-purple-50 dark:bg-purple-900/20 p-2 rounded border border-purple-200 dark:border-purple-800">
                              <p className="font-semibold text-purple-600 dark:text-purple-400 mb-1">🟣 OD Dates ({odDates.length} dates)</p>
                              <p className="text-[9px] text-slate-400 mb-1">On Duty — no deduction</p>
                              {odDates.map(d => <div key={d} className="text-purple-700 dark:text-purple-300">{fmt(d)}</div>)}
                            </div>
                          )}
                          <div className="bg-white dark:bg-slate-800 p-2 rounded border border-red-200 dark:border-red-800">
                            <div className="flex items-center justify-between mb-1">
                              <p className="font-semibold text-red-600 dark:text-red-400">⚠ Final TS Deduction ({getTimesheetPayableMissingDays(item)} of {item.missing_timesheets} days)</p>
                              <button
                                onClick={() => openExceptionModal(item)}
                                className="p-0.5 text-emerald-500 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 rounded shrink-0"
                                title="Give / manage timesheet exception"
                              >
                                <ShieldCheck size={12} />
                              </button>
                            </div>
                            {((item as any).timesheet_exception_type === 'full' || (item as any).timesheet_exception_type === 'partial') && (
                              <div className="text-emerald-600 dark:text-emerald-400 text-[10px] font-medium mb-1">
                                ✓ Exception granted: {(item as any).timesheet_exception_type === 'full' ? 'all missing days' : `${getTimesheetExceptionDaysApplied(item)} day(s)`} — no deduction
                                {(item as any).timesheet_exception_note && <span className="italic text-slate-500 dark:text-slate-400"> ("{(item as any).timesheet_exception_note}")</span>}
                              </div>
                            )}
                            {finalMissingDates.length > 0
                              ? finalMissingDates.map((d: string) => (
                                <div key={d} className="text-red-700 dark:text-red-300">
                                  {fmt(d)}
                                  {((item as any).timesheet_unapproved_dates || []).includes(d) && <span className="ml-1 text-[10px] font-medium text-amber-600 dark:text-amber-400">(TS not approved)</span>}
                                </div>
                              ))
                              : item.missing_timesheets === 0
                                ? <div className="text-green-600 italic">None — ₹0 deducted ✓</div>
                                : <div className="text-red-500 italic">{item.missing_timesheets} day(s)</div>
                            }
                          </div>
                          <div className="bg-orange-50 dark:bg-orange-900/20 p-2 rounded border border-orange-200 dark:border-orange-800">
                            <div className="flex items-center justify-between mb-1">
                              <p className="font-semibold text-orange-600 dark:text-orange-400">🔴 Missing/Incomplete Punches ({((item as any).missing_punches || 0) + ((item as any).covered_by_leave_dates || []).length} days)</p>
                              <button
                                onClick={() => openMissingPunchExceptionModal(item)}
                                className="p-0.5 text-emerald-500 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-900/30 rounded shrink-0"
                                title="Give / manage missing punch exception"
                              >
                                <ShieldCheck size={12} />
                              </button>
                            </div>
                            <p className="text-[9px] text-slate-400 mb-1">No biometric punch (or single punch) & no LMS leave → salary deducted</p>
                            {getMissingPunchExceptionDates(item).length > 0 && (
                              <div className="text-emerald-600 dark:text-emerald-400 text-[10px] font-medium mb-1">
                                ✓ Exception granted: {getMissingPunchExceptionDates(item).length} day(s) — no deduction
                                {(item as any).missing_punch_exception_note && <span className="italic text-slate-500 dark:text-slate-400"> ("{(item as any).missing_punch_exception_note}")</span>}
                              </div>
                            )}
                            {((item as any).missing_punch_dates || []).length > 0
                              ? ((item as any).missing_punch_dates as string[]).map((d: string) => {
                                const isIncomplete = ((item as any).incomplete_punch_dates || []).includes(d);
                                const isHalfDay = ((item as any).half_day_leave_dates || []).includes(d);
                                const isExcepted = getMissingPunchExceptionDates(item).includes(d);
                                return (
                                  <div key={d} className={isExcepted ? 'text-emerald-600 dark:text-emerald-400' : 'text-orange-700 dark:text-orange-300'}>
                                    {fmt(d)} {isIncomplete && <span className="text-amber-600 text-[9px] font-bold">(⚠️ Incomplete)</span>} {isHalfDay && <span className="text-blue-600 text-[9px] font-bold">(½ Half Day)</span>} {isExcepted && <span className="text-emerald-600 text-[9px] font-bold">✓ Excepted — no ded.</span>}
                                  </div>
                                );
                              })
                              : (item as any).missing_punches === 0
                                ? <div className="text-green-600 italic">None — ₹0 deducted ✓</div>
                                : <div className="text-orange-500 italic">{(item as any).missing_punches} day(s)</div>
                            }
                            {(() => {
                              const coveredDates = (item as any).covered_by_leave_dates || [];
                              if (coveredDates.length === 0) return null;
                              const odDates = (item as any).od_dates || [];
                              const odCoveredDates = coveredDates.filter((d: string) => odDates.includes(d));
                              const normalCoveredDates = coveredDates.filter((d: string) => !odDates.includes(d));
                              return (
                                <div className="mt-1 pt-1 border-t border-orange-200 dark:border-orange-700">
                                  {odCoveredDates.length > 0 && (
                                    <>
                                      <p className="text-[9px] text-green-600 dark:text-green-400 font-medium mb-0.5">✓ Approved OD (no deduction):</p>
                                      {odCoveredDates.map((d: string) => {
                                        const isIncomplete = ((item as any).incomplete_punch_dates || []).includes(d);
                                        const isHalfDay = ((item as any).half_day_leave_dates || []).includes(d);
                                        return (
                                          <div key={d} className="text-green-700 dark:text-green-300">
                                            {fmt(d)} ✓ {isIncomplete && <span className="text-amber-600 text-[9px] font-bold">(⚠️ Incomplete)</span>} {isHalfDay && <span className="text-blue-600 text-[9px] font-bold">(½ Half Day)</span>}
                                          </div>
                                        );
                                      })}
                                    </>
                                  )}
                                  {normalCoveredDates.length > 0 && (
                                    <>
                                      <p className="text-[9px] text-green-600 dark:text-green-400 font-medium mt-1 mb-0.5">✓ Covered by Leave (no missing punch ded.):</p>
                                      {normalCoveredDates.map((d: string) => {
                                        const isIncomplete = ((item as any).incomplete_punch_dates || []).includes(d);
                                        const isHalfDay = ((item as any).half_day_leave_dates || []).includes(d);
                                        return (
                                          <div key={d} className="text-green-700 dark:text-green-300">
                                            {fmt(d)} ✓ {isIncomplete && <span className="text-amber-600 text-[9px] font-bold">(⚠️ Incomplete)</span>} {isHalfDay && <span className="text-blue-600 text-[9px] font-bold">(½ Half Day)</span>}
                                          </div>
                                        );
                                      })}
                                    </>
                                  )}
                                </div>
                              );
                            })()}
                            {((item as any).sandwich_dates || []).length > 0 && (
                              <div className="mt-2 pt-2 border-t border-slate-200 dark:border-slate-700">
                                <p className="font-semibold text-orange-600 dark:text-orange-400 mb-1">🥪 Sandwich Deduction ({((item as any).sandwich_dates || []).length} days)</p>
                                <p className="text-[9px] text-slate-400 mb-1">No punch on Saturday AND Monday → Sunday deducted</p>
                                {((item as any).sandwich_dates as string[]).map((d: string) => (
                                  <div key={d} className="text-orange-700 dark:text-orange-300">{fmt(d)}</div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <Modal
        isOpen={!!salarySlipModal}
        onClose={() => setSalarySlipModal(null)}
        title="Salary Details"
        size="md"
        footer={<div className="flex justify-end"><Button onClick={() => setSalarySlipModal(null)}>Close</Button></div>}
      >
        {salarySlipModal && (
          <div className="space-y-4 py-2 font-mono text-sm text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 p-6 rounded border border-slate-200 dark:border-slate-700 shadow-inner overflow-hidden">
            <div className="flex justify-between border-b border-slate-300 dark:border-slate-600 pb-2 font-semibold flex-wrap gap-2">
              <div>EMPNAME: <span className="text-slate-900 dark:text-white uppercase">{salarySlipModal.employee?.name}</span></div>
              <div>EMPCODE: <span className="text-slate-900 dark:text-white">{salarySlipModal.employee?.employee_code || 'N/A'}</span></div>
            </div>

            <div className="grid grid-cols-2 gap-y-4 gap-x-2 pt-2 text-xs sm:text-sm">
              <div className="col-span-2 flex gap-2">MONTHLY SAL: <span className="font-semibold text-slate-900 dark:text-white">₹{formatCurrency(salarySlipModal.monthly_salary)}</span></div>
              <div className="col-span-2 flex gap-2">TOTAL DAYS: <span className="font-semibold text-slate-900 dark:text-white">{salarySlipModal.calculation_days || salarySlipModal.working_days || 26}</span></div>
              {isMidMonthJoinerItem(salarySlipModal, month, year) && (
                <div className="col-span-2 flex gap-2 items-center text-indigo-600 dark:text-indigo-400">
                  <span className="font-semibold">NEW JOINER:</span>
                  <span>Joined {salarySlipModal.employee?.joining_date} — salary prorated from that date</span>
                </div>
              )}
              {isMidMonthLeaverItem(salarySlipModal, month, year) && (
                <div className="col-span-2 flex gap-2 items-center text-amber-600 dark:text-amber-400">
                  <span className="font-semibold">RELIEVED:</span>
                  <span>Relieved {salarySlipModal.employee?.relieving_date} — salary prorated till that date</span>
                </div>
              )}

              <div>
                Timesheet missing days: <span className="font-semibold text-slate-900 dark:text-white">{salarySlipModal.missing_timesheets}</span>
                {((salarySlipModal as any).timesheet_exception_type === 'full' || (salarySlipModal as any).timesheet_exception_type === 'partial') && (
                  <span className="ml-2 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                    <ShieldCheck size={11} /> {(salarySlipModal as any).timesheet_exception_type === 'full' ? 'Full exception' : `${getTimesheetExceptionDaysApplied(salarySlipModal)}d excepted`}
                  </span>
                )}
              </div>
              <div>TS Deduction: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(getTimesheetDeduction(salarySlipModal))}</span></div>

              <div>LMS leaves taken: <span className="font-semibold text-slate-900 dark:text-white">{(salarySlipModal as any).total_leaves ?? salarySlipModal.unpaid_leaves}</span></div>
              <div>Unpaid leaves: <span className="font-semibold text-slate-900 dark:text-white">{salarySlipModal.unpaid_leaves}</span></div>

              <div className="col-span-2 flex gap-2">leave deduction: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(salarySlipModal.leave_deduction)}</span></div>

              <div>
                punch Missing: <span className="font-semibold text-slate-900 dark:text-white">{(salarySlipModal as any).missing_punches || 0}</span>
                {getMissingPunchExceptionDates(salarySlipModal).length > 0 && (
                  <span className="ml-2 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                    <ShieldCheck size={11} /> {getMissingPunchExceptionDates(salarySlipModal).length}d excepted
                  </span>
                )}
              </div>
              <div>Punch Ded.: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(getMissingPunchDeduction(salarySlipModal))}</span></div>

              <div>Half day leaves: <span className="font-semibold text-slate-900 dark:text-white">{((salarySlipModal as any).half_day_leave_dates || []).length}</span></div>
              <div>Incomplete punches: <span className="font-semibold text-slate-900 dark:text-white">{((salarySlipModal as any).incomplete_punch_dates || []).length}</span></div>

              <div>Sandwich days: <span className="font-semibold text-slate-900 dark:text-white">{(salarySlipModal as any).sandwich_deducted_days || 0}</span></div>
              <div>Sandwich Ded.: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency((salarySlipModal as any).sandwich_deduction_amount || 0)}</span></div>

              <div>Permission hours: <span className="font-semibold text-slate-900 dark:text-white">{salarySlipModal.permission_hours || 0}h</span></div>
              <div>Permission Ded.: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency((salarySlipModal as any).permission_deduction || 0)}</span></div>

              <div>Cumulative deductible excess: <span className="font-semibold text-slate-900 dark:text-white">{(salarySlipModal as any).hourly_short_hours || 0}h</span></div>
              <div>Hourly Ded.: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency((salarySlipModal as any).hourly_deduction || 0)}</span></div>
              {salarySlipModal.hourly_deduction_breakdown && (
                <div className="col-span-2 text-xs text-slate-600 dark:text-slate-400">
                  Breakdown: {salarySlipModal.hourly_deduction_breakdown.totalHours}h = {salarySlipModal.hourly_deduction_breakdown.fullDayBlocks} full-day block(s) (₹{formatCurrency(salarySlipModal.hourly_deduction_breakdown.fullDayDeduction)}) + {salarySlipModal.hourly_deduction_breakdown.halfDayBlocks} half-day block(s) (₹{formatCurrency(salarySlipModal.hourly_deduction_breakdown.halfDayDeduction)}) + {salarySlipModal.hourly_deduction_breakdown.remainingHours}h hourly (₹{formatCurrency(salarySlipModal.hourly_deduction_breakdown.remainingHoursDeduction)})
                </div>
              )}

              <div>Advance Deduction: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(salarySlipModal.advance_deduction || 0)}</span></div>
              <div />

              <div>Previous Month Balance: <span className="font-semibold text-blue-600 dark:text-blue-400">+₹{formatCurrency((salarySlipModal as any).previous_month_balance || 0)}</span></div>
              <div />

              <div>PF: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(salarySlipModal.pf_deduction || 0)}</span></div>
              <div>ESI: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(salarySlipModal.esi_deduction || 0)}</span></div>

              <div>Tax: <span className="font-semibold text-red-600 dark:text-red-400">₹{formatCurrency(salarySlipModal.tax_deduction || 0)}</span></div>
              <div>Bonus: <span className="font-semibold text-green-600 dark:text-green-400">+₹{formatCurrency(salarySlipModal.bonus || 0)}</span></div>

              <div>Sunday Work: <span className="font-semibold text-green-600 dark:text-green-400">+₹{formatCurrency(Math.round((salarySlipModal.monthly_salary / ((month && year) ? new Date(year, month, 0).getDate() : 30)) * safeNumber(salarySlipModal.sunday_work_days, 0)))}</span></div>
              <div />
            </div>

            <div className="border-t border-slate-300 dark:border-slate-600 pt-4 mt-4 text-base sm:text-lg">
              Total sal after deduction: <span className="font-bold text-slate-900 dark:text-white ml-2">₹{formatCurrency(getNetSalary(salarySlipModal, month, year))}</span>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={!!missingPunchDetailsModal}
        onClose={() => setMissingPunchDetailsModal(null)}
        title={`${missingPunchDetailsModal?.employee?.name || 'Employee'} - Missing Punches`}
        size="md"
        footer={
          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setMissingPunchDetailsModal(null)}>Close</Button>
          </div>
        }
      >
        {missingPunchDetailsModal && (() => {
          const item = missingPunchDetailsModal as any;
          const missingDates = item.missing_punch_dates || [];
          const incompleteDates = item.incomplete_punch_dates || [];
          const incompleteTimes = item.incomplete_punch_times || {};
          const coveredDates = item.covered_by_leave_dates || [];
          const halfDayDates = item.half_day_leave_dates || [];
          const odDates = item.od_dates || [];

          return (
            <div className="space-y-4">
              <div className="bg-orange-50 dark:bg-orange-900/20 p-4 rounded-lg border border-orange-200 dark:border-orange-800">
                <h4 className="font-semibold text-orange-700 dark:text-orange-400 mb-2 border-b border-orange-200 dark:border-orange-800 pb-2">Deducted Missing Punches ({missingDates.length} days)</h4>
                <p className="text-xs text-orange-600 dark:text-orange-500 mb-3">These days have no approved leave in the LMS, so salary is deducted.</p>
                <ul className="list-disc pl-5 space-y-1.5">
                  {missingDates.map((d: string) => {
                    const isIncomplete = incompleteDates.includes(d);
                    const punchTime = incompleteTimes[d];
                    return (
                      <li key={d} className="text-sm text-slate-700 dark:text-slate-300">
                        {new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' })}
                        {isIncomplete ? <span className="text-amber-600 font-medium ml-2">(⚠️ Incomplete Punch {punchTime ? `- single punch at ${punchTime}` : '- missing in/out'})</span> : <span className="text-red-600 font-medium ml-2">(No Punch at all)</span>}
                      </li>
                    );
                  })}
                  {missingDates.length === 0 && <li className="text-sm text-slate-500">None</li>}
                </ul>
              </div>

              {coveredDates.length > 0 && (
                <div className="bg-green-50 dark:bg-green-900/20 p-4 rounded-lg border border-green-200 dark:border-green-800">
                  <h4 className="font-semibold text-green-700 dark:text-green-400 mb-2 border-b border-green-200 dark:border-green-800 pb-2">Covered by Leave ({coveredDates.length} days)</h4>
                  <p className="text-xs text-green-600 dark:text-green-500 mb-3">These days had an approved leave or OD, so the missing punch deduction is waived.</p>
                  <ul className="list-disc pl-5 space-y-1.5">
                    {coveredDates.map((d: string) => {
                      const isIncomplete = incompleteDates.includes(d);
                      const punchTime = incompleteTimes[d];
                      const isOd = odDates.includes(d);
                      const isHalfDay = halfDayDates.includes(d);
                      return (
                        <li key={d} className="text-sm text-slate-700 dark:text-slate-300">
                          {new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' })}
                          {isIncomplete && <span className="text-amber-600 font-medium ml-2">(⚠️ Incomplete Punch {punchTime ? `- single punch at ${punchTime}` : ''})</span>}
                          {isOd ? <span className="text-green-600 font-medium ml-2">- OD Approved</span> : isHalfDay ? <span className="text-green-600 font-medium ml-2">- Half Day Leave Approved</span> : <span className="text-green-600 font-medium ml-2">- Leave Approved</span>}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          );
        })()}
      </Modal>

      <Modal
        isOpen={!!showHoldModalItemId}
        onClose={() => { setShowHoldModalItemId(null); setHoldReasonText(''); }}
        title="Hold Salary"
        size="sm"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => { setShowHoldModalItemId(null); setHoldReasonText(''); }}>Cancel</Button>
            <Button
              variant="primary"
              onClick={submitHoldSalary}
              disabled={holdingSalary || !holdReasonText.trim()}
            >
              {holdingSalary ? 'Processing...' : 'Confirm Hold'}
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Specify the reason for holding the salary for{' '}
            <b>{items.find(i => i.id === showHoldModalItemId)?.employee?.name}</b>. An email notification will be sent automatically.
          </p>
          <div>
            <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Reason for Hold</label>
            <textarea
              value={holdReasonText}
              onChange={(e) => setHoldReasonText(e.target.value)}
              placeholder="e.g. Timesheet mismatch, Pending documentation..."
              rows={3}
              className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={!!exceptionModalItem}
        onClose={() => setExceptionModalItem(null)}
        title={`Timesheet Exception${exceptionModalItem?.employee?.name ? ` — ${exceptionModalItem.employee.name}` : ''}`}
        size="sm"
        footer={
          <div className="flex justify-between items-center w-full">
            <div>
              {exceptionModalItem && (((exceptionModalItem as any).timesheet_exception_type === 'full' || (exceptionModalItem as any).timesheet_exception_type === 'partial')) && (
                <Button
                  variant="outline"
                  onClick={() => exceptionModalItem && removeTimesheetException(exceptionModalItem)}
                  disabled={savingException}
                  className="text-red-600 border-red-200 hover:bg-red-50"
                >
                  Remove Exception
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setExceptionModalItem(null)}>Cancel</Button>
              <Button onClick={saveTimesheetException} disabled={savingException}>
                {savingException ? 'Saving...' : 'Save Exception'}
              </Button>
            </div>
          </div>
        }
      >
        {exceptionModalItem && (
          <div className="space-y-4 py-2">
            <div className="p-3 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 rounded-lg">
              <p className="text-emerald-800 dark:text-emerald-300 text-xs">
                This employee has <strong>{safeNumber(exceptionModalItem.missing_timesheets, 0)}</strong> missing timesheet day(s) for this payroll.
                Giving an exception means salary will <strong>not</strong> be deducted for the excepted days.
              </p>
            </div>

            <div className="space-y-2">
              <label className="flex items-start gap-2 p-2.5 border border-slate-200 dark:border-slate-700 rounded-md cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                <input
                  type="radio"
                  name="exceptionType"
                  className="mt-0.5"
                  checked={exceptionType === 'full'}
                  onChange={() => setExceptionType('full')}
                />
                <span className="text-sm text-slate-700 dark:text-slate-300">
                  <span className="font-medium">Exception for all missing days</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400">No timesheet deduction at all for this employee, this payroll.</span>
                </span>
              </label>

              <label className="flex items-start gap-2 p-2.5 border border-slate-200 dark:border-slate-700 rounded-md cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                <input
                  type="radio"
                  name="exceptionType"
                  className="mt-0.5"
                  checked={exceptionType === 'partial'}
                  onChange={() => setExceptionType('partial')}
                />
                <span className="text-sm text-slate-700 dark:text-slate-300 flex-1">
                  <span className="font-medium">Exception for a specific number of days</span>
                  <span className="block text-xs text-slate-500 dark:text-slate-400 mb-1.5">Remaining missing days are still deducted as usual.</span>
                  {exceptionType === 'partial' && (
                    <input
                      type="number"
                      value={exceptionDaysInput}
                      onChange={(e) => setExceptionDaysInput(e.target.value)}
                      min="0"
                      max={safeNumber(exceptionModalItem.missing_timesheets, 0)}
                      step="1"
                      placeholder="Number of days"
                      className="w-full px-3 py-1.5 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      onClick={(e) => e.stopPropagation()}
                    />
                  )}
                </span>
              </label>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Reason (optional)</label>
              <textarea
                value={exceptionNoteInput}
                onChange={(e) => setExceptionNoteInput(e.target.value)}
                placeholder="e.g. Approved WFH without timesheet access, client-site work..."
                rows={2}
                className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={!!missingPunchExceptionModalItem}
        onClose={() => setMissingPunchExceptionModalItem(null)}
        title={`Missing Punch Exception${missingPunchExceptionModalItem?.employee?.name ? ` — ${missingPunchExceptionModalItem.employee.name}` : ''}`}
        size="sm"
        footer={
          <div className="flex justify-between items-center w-full">
            <div>
              {missingPunchExceptionModalItem && getMissingPunchExceptionDates(missingPunchExceptionModalItem).length > 0 && (
                <Button
                  variant="outline"
                  onClick={() => missingPunchExceptionModalItem && removeMissingPunchException(missingPunchExceptionModalItem)}
                  disabled={savingMissingPunchException}
                  className="text-red-600 border-red-200 hover:bg-red-50"
                >
                  Remove Exception
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setMissingPunchExceptionModalItem(null)}>Cancel</Button>
              <Button onClick={saveMissingPunchException} disabled={savingMissingPunchException}>
                {savingMissingPunchException ? 'Saving...' : 'Save Exception'}
              </Button>
            </div>
          </div>
        }
      >
        {missingPunchExceptionModalItem && (() => {
          const allDates: string[] = (missingPunchExceptionModalItem as any).missing_punch_dates || [];
          const incompleteDates: string[] = (missingPunchExceptionModalItem as any).incomplete_punch_dates || [];
          const allSelected = allDates.length > 0 && allDates.every(d => missingPunchExceptionSelectedDates.has(d));

          return (
            <div className="space-y-4 py-2">
              <div className="p-3 bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 rounded-lg">
                <p className="text-emerald-800 dark:text-emerald-300 text-xs">
                  This employee has <strong>{allDates.length}</strong> missing punch day(s) for this payroll.
                  Check the specific day(s) you want to except — salary will <strong>not</strong> be deducted for checked days only.
                </p>
              </div>

              {allDates.length === 0 ? (
                <p className="text-sm text-slate-500 dark:text-slate-400 italic">No missing punch days to except.</p>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest">
                      Missing Punch Days ({missingPunchExceptionSelectedDates.size} of {allDates.length} selected)
                    </label>
                    <button
                      type="button"
                      onClick={() => setAllMissingPunchExceptionDates(!allSelected)}
                      className="text-xs font-medium text-emerald-600 hover:text-emerald-800"
                    >
                      {allSelected ? 'Clear all' : 'Select all'}
                    </button>
                  </div>
                  <div className="max-h-64 overflow-y-auto space-y-1.5 pr-1">
                    {allDates.map((d) => {
                      const isIncomplete = incompleteDates.includes(d);
                      const checked = missingPunchExceptionSelectedDates.has(d);
                      return (
                        <label
                          key={d}
                          className={`flex items-center gap-2 p-2 border rounded-md cursor-pointer transition-colors ${checked ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-900/20 dark:border-emerald-800' : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleMissingPunchExceptionDate(d)}
                          />
                          <span className="text-sm text-slate-700 dark:text-slate-300">
                            {new Date(d).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })}
                            {isIncomplete && <span className="text-amber-600 font-medium ml-2 text-xs">(⚠️ Incomplete Punch)</span>}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-400 uppercase tracking-widest mb-2">Reason (optional)</label>
                <textarea
                  value={missingPunchExceptionNoteInput}
                  onChange={(e) => setMissingPunchExceptionNoteInput(e.target.value)}
                  placeholder="e.g. Biometric device offline that day, approved WFH..."
                  rows={2}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}