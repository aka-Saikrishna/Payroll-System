/**
 * VEEKAY Payroll Calculation Engine
 *
 * This is the single authoritative source of payroll math. It is pure
 * (no I/O) and deterministic: given the same inputs it always produces the
 * same output. Nothing in the frontend or elsewhere in the backend may
 * duplicate these formulas.
 */

export const MONTHLY_PAID_LEAVE_DAYS = 1;

export class PayrollValidationError extends Error {}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Rounds to whole rupees, matching the Register of Wages spreadsheets, which
 * carry every payable figure as ROUND(x, 0).
 *
 * This replaced an earlier round-to-nearest-10 convention. That version was
 * not a systematic overpayment — it rounded up and down roughly evenly — but
 * its half-up tie-break biased it +0.50 per rounding, and more importantly no
 * row ever matched the register exactly, so the sheets could not be used to
 * verify payroll. Whole rupees make the two reconcile line for line.
 */
export function round0(n: number): number {
  return Math.round(n);
}

/**
 * Rounds to the nearest 10 rupees, used for Net Salary — the figure actually
 * handed over. It always ends in a zero so the payout can be made without
 * counting out odd rupees.
 *
 * Only the net is rounded this way. Everything feeding it stays in whole
 * rupees, so the register still reconciles and the gap between this and the
 * unrounded net is exactly what the rounding moved.
 */
export function round10(n: number): number {
  return Math.round(n / 10) * 10;
}

// ------------------------------------------------------------------
// Attendance-derived fields (per employee)
// ------------------------------------------------------------------

export interface AttendanceDerivedInput {
  workingDays: number;
  presentDays: number;
  actualAbsentDays: number;
  /**
   * Whether this employee is entitled to the 1-day-per-month absence
   * forgiveness. Opt-in per employee — when false, every absent day is
   * deductible (matching the factory's manual register).
   */
  paidLeaveApplicable: boolean;
}

export interface AttendanceDerivedResult {
  paidLeave: number;
  paidLeaveUsed: number;
  deductibleAbsentDays: number;
  payableDays: number;
}

/** Attendance is entered as actual absent-day counts; presence is the remainder. */
export function computePresentDaysFromAbsences(workingDays: number, actualAbsentDays: number): number {
  if (workingDays < 0) throw new PayrollValidationError("Working days cannot be negative");
  if (actualAbsentDays < 0) throw new PayrollValidationError("Actual absent days cannot be negative");
  if (actualAbsentDays > workingDays) {
    throw new PayrollValidationError("Actual absent days cannot exceed working days");
  }
  return workingDays - actualAbsentDays;
}

export function computeAttendanceDerivedFields(input: AttendanceDerivedInput): AttendanceDerivedResult {
  const { workingDays, presentDays, actualAbsentDays, paidLeaveApplicable } = input;

  if (workingDays < 0) throw new PayrollValidationError("Working days cannot be negative");
  if (presentDays < 0) throw new PayrollValidationError("Present days cannot be negative");
  if (actualAbsentDays < 0) throw new PayrollValidationError("Actual absent days cannot be negative");
  if (presentDays > workingDays) throw new PayrollValidationError("Present days cannot exceed working days");

  const paidLeave = paidLeaveApplicable ? MONTHLY_PAID_LEAVE_DAYS : 0;
  const paidLeaveUsed = Math.min(actualAbsentDays, paidLeave);
  const deductibleAbsentDays = Math.max(actualAbsentDays - paidLeaveUsed, 0);
  const payableDays = workingDays - deductibleAbsentDays;

  return { paidLeave, paidLeaveUsed, deductibleAbsentDays, payableDays };
}

// ------------------------------------------------------------------
// Salary after absence
// ------------------------------------------------------------------

export interface SalaryAfterAbsenceResult {
  dailySalary: number;
  absenceDeduction: number;
  salaryAfterAbsence: number;
}

export function computeSalaryAfterAbsence(
  monthlySalary: number,
  workingDays: number,
  deductibleAbsentDays: number
): SalaryAfterAbsenceResult {
  if (monthlySalary < 0) throw new PayrollValidationError("Monthly salary cannot be negative");
  if (workingDays <= 0) {
    return { dailySalary: 0, absenceDeduction: 0, salaryAfterAbsence: round2(monthlySalary) };
  }
  const dailySalary = monthlySalary / workingDays;
  const absenceDeduction = round2(dailySalary * deductibleAbsentDays);
  const salaryAfterAbsence = round2(monthlySalary - absenceDeduction);
  return { dailySalary: round2(dailySalary), absenceDeduction, salaryAfterAbsence };
}

// ------------------------------------------------------------------
// Full attendance bonus
//
// IMPORTANT: paid leave protects salary, not the attendance bonus. Eligibility
// requires the employee to be present on every working day, with no absences
// and no paid leave used.
// ------------------------------------------------------------------

export interface BonusRuleConfig {
  enabled: boolean;
  amount: number;
}

/**
 * Full attendance means present on every working day in the payroll period.
 * In this system, `workingDays` is the month's displayed day count (for
 * example, 30 in a 30-day month), so attendance must meet that exact count.
 */
export interface BonusEligibilityInput {
  workingDays: number;
  presentDays: number;
  actualAbsentDays: number;
  /** A forgiven absence is still an absence as far as the bonus is concerned. */
  paidLeaveUsed: number;
  /**
   * Whether attendance was actually entered for this employee this month.
   *
   * Required because presentDays is derived as workingDays - absences, so an
   * employee nobody keyed reads as perfectly present and would collect the
   * bonus for a month with no attendance at all. Presence has to be recorded
   * to be rewarded.
   */
  attendanceRecorded: boolean;
}

/** An object rather than five positional arguments: four of these are
 *  interchangeable numbers and a transposed pair would silently misprice. */
export function computeBonusEligibility(input: BonusEligibilityInput): boolean {
  const { workingDays, presentDays, actualAbsentDays, paidLeaveUsed, attendanceRecorded } = input;
  if (workingDays <= 0) return false;
  if (!attendanceRecorded) return false;
  return presentDays === workingDays && actualAbsentDays === 0 && paidLeaveUsed === 0;
}

/**
 * Unlike PF/ESI/PT, the bonus is switched on per month from the salary sheet,
 * and the caller passes `bonusRule` as null when that month's toggle is off.
 * The rule's own `enabled` flag is deliberately NOT consulted: it was a second
 * hidden switch that silently blocked payment while the month looked enabled.
 * The rule now supplies only the amount and its effective date range.
 *
 * So anything paying out requires: the month is on (rule passed in at all),
 * the employee is entitled, and attendance was complete.
 */
export function computeBonus(
  bonusRule: BonusRuleConfig | null,
  applicable: boolean,
  isEligible: boolean
): number {
  if (!applicable || !bonusRule || !isEligible) return 0;
  return round2(bonusRule.amount);
}

// ------------------------------------------------------------------
// Statutory deductions — PF, ESI, PT
// All rates/slabs/ceilings are rule-driven; nothing is hard-coded here.
// ------------------------------------------------------------------

export interface PfRuleConfig {
  enabled: boolean;
  ratePercent: number;
  wageCeiling: number | null;
}

// PF is charged on Basic Salary prorated by payable days (working days minus
// deductible absences). Paid leave days count toward PF — only unprotected
// absences reduce the PF base.
//   PF = ROUND(Basic Salary / Working Days * Payable Days * Rate%)
export function computePf(
  rule: PfRuleConfig | null,
  applicable: boolean,
  basicSalary: number,
  workingDays: number,
  payableDays: number
): number {
  if (!applicable || !rule || !rule.enabled) return 0;
  if (workingDays <= 0) return 0;
  const cappedBasic = rule.wageCeiling != null ? Math.min(basicSalary, rule.wageCeiling) : basicSalary;
  const proRatedBasic = (cappedBasic / workingDays) * payableDays;
  return Math.round(proRatedBasic * (rule.ratePercent / 100));
}

export interface EsiRuleConfig {
  enabled: boolean;
  ratePercent: number;
  wageCeiling: number | null;
}

export function computeEsi(rule: EsiRuleConfig | null, applicable: boolean, wageBase: number): number {
  if (!applicable || !rule || !rule.enabled) return 0;
  if (rule.wageCeiling != null && wageBase > rule.wageCeiling) return 0;
  return Math.ceil(wageBase * (rule.ratePercent / 100));
}

export interface PtSlabConfig {
  minSalary: number;
  maxSalary: number | null;
  ptAmount: number;
}

export function computePt(slabs: PtSlabConfig[], applicable: boolean, wageBase: number): number {
  if (!applicable || slabs.length === 0) return 0;
  const slab = slabs.find((s) => wageBase >= s.minSalary && (s.maxSalary == null || wageBase <= s.maxSalary));
  return slab ? round2(slab.ptAmount) : 0;
}

// ------------------------------------------------------------------
// Over-Time / Late Hours (Register of Wages format)
//
// dailyRate is the same per-day rate used for absence deduction (Monthly
// Salary / Working Days), rounded to the nearest rupee. otDays is entered
// manually by the admin (fractional days allowed). The resulting amount is
// rounded to whole rupees and added into Total Earnings, matching the
// register's Daily Rate x OT Days column.
// ------------------------------------------------------------------

export function computeDailyRate(monthlySalary: number, workingDays: number): number {
  if (workingDays <= 0) return 0;
  return Math.round(monthlySalary / workingDays);
}

export function computeOvertimeAmount(otDays: number, dailyRate: number): number {
  if (otDays <= 0) return 0;
  return round0(otDays * dailyRate);
}

/**
 * Other Salary is entered as a monthly figure and earned pro rata like the
 * salary itself — the full amount for a full month, reduced by unprotected
 * absences. The raw monthly figure is what gets stored; this is what is
 * actually paid, so anything reporting earnings must use this, not the raw
 * value, or the register will not add up.
 */
export function computeProratedOtherAmount(
  otherAmount: number,
  workingDays: number,
  payableDays: number
): number {
  if (workingDays <= 0) return round2(otherAmount);
  return round2((otherAmount / workingDays) * payableDays);
}

// ------------------------------------------------------------------
// Full pipeline
// ------------------------------------------------------------------

export interface EmployeePayrollInput {
  basicSalary: number;
  monthlySalary: number;
  workingDays: number;
  presentDays: number;
  actualAbsentDays: number;
  advanceAmount: number;
  canteenCharges: number;
  otDays: number;
  otherAmount: number;
  paidLeaveApplicable: boolean;
  pfApplicable: boolean;
  esiApplicable: boolean;
  ptApplicable: boolean;
  bonusApplicable: boolean;
  /** Whether any attendance was entered for this employee this month. */
  attendanceRecorded: boolean;
  bonusRule: BonusRuleConfig | null;
  pfRule: PfRuleConfig | null;
  esiRule: EsiRuleConfig | null;
  ptSlabs: PtSlabConfig[];
}

export interface EmployeePayrollResult {
  workingDays: number;
  presentDays: number;
  actualAbsentDays: number;
  paidLeave: number;
  paidLeaveUsed: number;
  deductibleAbsentDays: number;
  payableDays: number;

  absenceDeduction: number;
  salaryAfterAbsence: number;
  bonusEligible: boolean;
  bonus: number;
  dailyRate: number;
  otDays: number;
  otAmount: number;
  otherAmount: number;
  totalEarnings: number;

  esi: number;
  pf: number;
  pt: number;
  advance: number;
  canteenCharges: number;
  totalDeductions: number;

  netSalary: number;
}

export function calculateEmployeePayroll(input: EmployeePayrollInput): EmployeePayrollResult {
  if (input.advanceAmount < 0) throw new PayrollValidationError("Advance cannot be negative");
  if (input.canteenCharges < 0) throw new PayrollValidationError("Canteen charges cannot be negative");
  if (input.otDays < 0) throw new PayrollValidationError("OT days cannot be negative");
  if (input.otherAmount < 0) throw new PayrollValidationError("Other amount cannot be negative");

  const { paidLeave, paidLeaveUsed, deductibleAbsentDays, payableDays } = computeAttendanceDerivedFields({
    workingDays: input.workingDays,
    presentDays: input.presentDays,
    actualAbsentDays: input.actualAbsentDays,
    paidLeaveApplicable: input.paidLeaveApplicable,
  });

  const { absenceDeduction, salaryAfterAbsence } = computeSalaryAfterAbsence(
    input.monthlySalary,
    input.workingDays,
    deductibleAbsentDays
  );

  const bonusEligible = computeBonusEligibility({
    workingDays: input.workingDays,
    presentDays: input.presentDays,
    actualAbsentDays: input.actualAbsentDays,
    paidLeaveUsed,
    attendanceRecorded: input.attendanceRecorded,
  });
  const bonus = computeBonus(input.bonusRule, input.bonusApplicable, bonusEligible);

  const dailyRate = computeDailyRate(input.monthlySalary, input.workingDays);
  const otAmount = computeOvertimeAmount(input.otDays, dailyRate);

  const otherAmount = computeProratedOtherAmount(input.otherAmount, input.workingDays, payableDays);
  const totalEarnings = round0(salaryAfterAbsence + bonus + otAmount + otherAmount);

  // PF is levied on Basic Salary prorated by payable days (see computePf).
  // ESI is levied on Salary After Absence — the Rate of Pay after the
  // absentee deduction, excluding bonus/OT.
  const pf = computePf(input.pfRule, input.pfApplicable, input.basicSalary, input.workingDays, payableDays);
  const esi = computeEsi(input.esiRule, input.esiApplicable, salaryAfterAbsence);
  // Professional Tax is levied on the full contracted Rate of Pay, not on
  // the absence-adjusted amount — verified against the factory's register
  // (a worker on Rs.21,000/month still pays the Rs.200 slab in a month where
  // absences cut his earned salary to Rs.10,161).
  const pt = computePt(input.ptSlabs, input.ptApplicable, input.monthlySalary);
  const advance = round2(input.advanceAmount);
  const canteenCharges = round2(input.canteenCharges);

  const totalDeductions = round2(esi + pf + pt + advance + canteenCharges);
  const netSalary = round10(totalEarnings - totalDeductions);

  return {
    workingDays: input.workingDays,
    presentDays: input.presentDays,
    actualAbsentDays: input.actualAbsentDays,
    paidLeave,
    paidLeaveUsed,
    deductibleAbsentDays,
    payableDays,
    absenceDeduction,
    salaryAfterAbsence,
    bonusEligible,
    bonus,
    dailyRate,
    otDays: input.otDays,
    otAmount,
    otherAmount,
    totalEarnings,
    esi,
    pf,
    pt,
    advance,
    canteenCharges,
    totalDeductions,
    netSalary,
  };
}
