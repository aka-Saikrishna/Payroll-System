import { describe, expect, it } from "vitest";
import {
  calculateEmployeePayroll,
  computeAttendanceDerivedFields,
  computePresentDaysFromAbsences,
  computeBonus,
  computeBonusEligibility,
  computeDailyRate,
  computeEsi,
  computeOvertimeAmount,
  computePf,
  computePt,
  computeSalaryAfterAbsence,
  PayrollValidationError,
  round0,
  computeNetSalary,
} from "./engine";

describe("computePresentDaysFromAbsences", () => {
  it("zero actual absences means present for every working day", () => {
    expect(computePresentDaysFromAbsences(30, 0)).toBe(30);
  });

  it("subtracts actual absences from the monthly working-day count", () => {
    expect(computePresentDaysFromAbsences(30, 1)).toBe(29);
  });

  it("rejects absent days greater than working days", () => {
    expect(() => computePresentDaysFromAbsences(30, 31)).toThrow(PayrollValidationError);
  });
});

describe("computeAttendanceDerivedFields — monthly paid leave rule", () => {
  it("0 absence: paid leave unused, nothing deductible", () => {
    const r = computeAttendanceDerivedFields({ workingDays: 25, presentDays: 25, actualAbsentDays: 0, paidLeaveApplicable: true });
    expect(r).toEqual({ paidLeave: 1, paidLeaveUsed: 0, deductibleAbsentDays: 0, payableDays: 25 });
  });

  it("1 absence: fully absorbed by paid leave", () => {
    const r = computeAttendanceDerivedFields({ workingDays: 25, presentDays: 24, actualAbsentDays: 1, paidLeaveApplicable: true });
    expect(r).toEqual({ paidLeave: 1, paidLeaveUsed: 1, deductibleAbsentDays: 0, payableDays: 25 });
  });

  it("2 absence: 1 covered, 1 deductible", () => {
    const r = computeAttendanceDerivedFields({ workingDays: 25, presentDays: 23, actualAbsentDays: 2, paidLeaveApplicable: true });
    expect(r).toEqual({ paidLeave: 1, paidLeaveUsed: 1, deductibleAbsentDays: 1, payableDays: 24 });
  });

  it("4 absence: 1 covered, 3 deductible (spec example)", () => {
    const r = computeAttendanceDerivedFields({ workingDays: 25, presentDays: 21, actualAbsentDays: 4, paidLeaveApplicable: true });
    expect(r).toEqual({ paidLeave: 1, paidLeaveUsed: 1, deductibleAbsentDays: 3, payableDays: 22 });
  });

  it("never produces negative deductible absence", () => {
    const r = computeAttendanceDerivedFields({ workingDays: 25, presentDays: 25, actualAbsentDays: 0, paidLeaveApplicable: true });
    expect(r.deductibleAbsentDays).toBeGreaterThanOrEqual(0);
  });

  it("rejects present days exceeding working days", () => {
    expect(() =>
      computeAttendanceDerivedFields({ workingDays: 25, presentDays: 26, actualAbsentDays: 0, paidLeaveApplicable: true })
    ).toThrow(PayrollValidationError);
  });
});

describe("computeAttendanceDerivedFields — paid leave is opt-in per employee", () => {
  it("when NOT entitled, every absent day is deductible (matches the factory register)", () => {
    const r = computeAttendanceDerivedFields({
      workingDays: 31,
      presentDays: 29,
      actualAbsentDays: 2,
      paidLeaveApplicable: false,
    });
    expect(r).toEqual({ paidLeave: 0, paidLeaveUsed: 0, deductibleAbsentDays: 2, payableDays: 29 });
  });

  it("when NOT entitled, a single absence is still deducted", () => {
    const r = computeAttendanceDerivedFields({
      workingDays: 31,
      presentDays: 30,
      actualAbsentDays: 1,
      paidLeaveApplicable: false,
    });
    expect(r.deductibleAbsentDays).toBe(1);
    expect(r.payableDays).toBe(30);
  });

  it("entitled vs not entitled differ by exactly one forgiven day", () => {
    const base = { workingDays: 31, presentDays: 29, actualAbsentDays: 2 };
    const withLeave = computeAttendanceDerivedFields({ ...base, paidLeaveApplicable: true });
    const withoutLeave = computeAttendanceDerivedFields({ ...base, paidLeaveApplicable: false });
    expect(withoutLeave.deductibleAbsentDays - withLeave.deductibleAbsentDays).toBe(1);
  });
});

describe("computeSalaryAfterAbsence", () => {
  it("spec example: 20000 salary, 25 working days, 3 deductible absent -> 2400 deduction", () => {
    const r = computeSalaryAfterAbsence(20000, 25, 3);
    expect(r.dailySalary).toBe(800);
    expect(r.absenceDeduction).toBe(2400);
    expect(r.salaryAfterAbsence).toBe(17600);
  });

  it("no deduction when deductible absence is zero", () => {
    const r = computeSalaryAfterAbsence(20000, 25, 0);
    expect(r.absenceDeduction).toBe(0);
    expect(r.salaryAfterAbsence).toBe(20000);
  });
});

describe("full attendance bonus eligibility", () => {
  /** A fully-present month with attendance actually entered. */
  const present = (workingDays: number) => ({
    workingDays,
    presentDays: workingDays,
    actualAbsentDays: 0,
    paidLeaveUsed: 0,
    attendanceRecorded: true,
  });

  it("present every working day (31 of 31) -> eligible", () => {
    expect(computeBonusEligibility(present(31))).toBe(true);
  });

  it("present every day of a 30-day month -> eligible", () => {
    expect(computeBonusEligibility(present(30))).toBe(true);
  });

  it("a single absence loses the bonus", () => {
    expect(computeBonusEligibility({ ...present(31), presentDays: 30, actualAbsentDays: 1 })).toBe(false);
  });

  it("requires all 30 displayed working days, not a reduced weekday/holiday count", () => {
    expect(computeBonusEligibility({ ...present(30), presentDays: 26 })).toBe(false);
  });

  it("zero working days -> NOT eligible", () => {
    expect(computeBonusEligibility({ ...present(0) })).toBe(false);
  });

  // Paid leave protects salary but never earns the bonus.
  it("paid leave used disqualifies the bonus", () => {
    expect(
      computeBonusEligibility({ ...present(30), presentDays: 29, actualAbsentDays: 1, paidLeaveUsed: 1 })
    ).toBe(false);
    expect(computeBonusEligibility({ ...present(30), paidLeaveUsed: 1 })).toBe(false);
  });

  // The one that was actually paying out wrongly. presentDays is derived as
  // workingDays - absences, so an employee nobody keyed looks perfectly
  // present. Every bonus paid in Nov 2026 was of exactly this shape.
  it("a month with no attendance entered earns nothing, however present it looks", () => {
    expect(computeBonusEligibility({ ...present(30), attendanceRecorded: false })).toBe(false);
  });

  it("the same employee qualifies once their attendance is entered", () => {
    expect(computeBonusEligibility({ ...present(30), attendanceRecorded: true })).toBe(true);
  });

  // The month is the switch: callers pass null when the monthly toggle is off.
  it("computeBonus returns 0 when no rule applies to the month", () => {
    expect(computeBonus(null, true, true)).toBe(0);
  });

  // The rule's own enabled flag is no longer a gate — it was a second hidden
  // switch that blocked payment while the month looked enabled.
  it("computeBonus pays from a rule regardless of its enabled flag", () => {
    expect(computeBonus({ enabled: false, amount: 200 }, true, true)).toBe(200);
  });

  it("computeBonus returns configured amount when eligible and enabled", () => {
    expect(computeBonus({ enabled: true, amount: 200 }, true, true)).toBe(200);
  });

  it("computeBonus returns 0 when not eligible even if enabled", () => {
    expect(computeBonus({ enabled: true, amount: 200 }, true, false)).toBe(0);
  });

  // Per-employee entitlement, set in bulk from the Employees page.
  it("computeBonus returns 0 when the employee is not entitled, however eligible", () => {
    expect(computeBonus({ enabled: true, amount: 200 }, false, true)).toBe(0);
  });

  it("full attendance but bonus not applicable to this employee -> no bonus", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 25,
      actualAbsentDays: 0,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: false,
      attendanceRecorded: true,
      bonusRule: { enabled: true, amount: 200 },
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });
    expect(r.bonusEligible).toBe(true); // attendance was perfect
    expect(r.bonus).toBe(0); // but the employee is not entitled
    expect(r.totalEarnings).toBe(20000);
  });

  it("awards the bonus only for full present-days attendance", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 30,
      presentDays: 30,
      actualAbsentDays: 0,
      advanceAmount: 0,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: { enabled: true, amount: 200 },
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });

    expect(r.bonusEligible).toBe(true);
    expect(r.bonus).toBe(200);
  });

  it("does not award the bonus when only weekly-workday attendance is complete", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 30,
      presentDays: 26,
      actualAbsentDays: 0,
      advanceAmount: 0,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: { enabled: true, amount: 200 },
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });

    expect(r.bonusEligible).toBe(false);
    expect(r.bonus).toBe(0);
  });
});

describe("PF calculation", () => {
  it("not applicable -> 0", () => {
    expect(computePf({ enabled: true, ratePercent: 12, wageCeiling: null }, false, 20000, 30, 30)).toBe(0);
  });

  it("applies rate to full Basic Salary with no ceiling, under full attendance", () => {
    expect(computePf({ enabled: true, ratePercent: 12, wageCeiling: null }, true, 20000, 30, 30)).toBe(2400);
  });

  it("caps Basic Salary at the configured ceiling before prorating", () => {
    expect(computePf({ enabled: true, ratePercent: 12, wageCeiling: 15000 }, true, 20000, 30, 30)).toBe(1800);
  });

  // 14000 / 31 * 30 * 12% = 1625.806... -> rounds to Rs.1626.
  it("prorates Basic Salary by Payable Days / Working Days, rounded to the nearest rupee", () => {
    expect(computePf({ enabled: true, ratePercent: 12, wageCeiling: null }, true, 14000, 31, 30)).toBe(1626);
  });

  it("0 payable days -> PF of 0", () => {
    expect(computePf({ enabled: true, ratePercent: 12, wageCeiling: null }, true, 14000, 31, 0)).toBe(0);
  });
});

describe("ESI calculation", () => {
  it("applies configured rate below ceiling", () => {
    expect(computeEsi({ enabled: true, ratePercent: 0.75, wageCeiling: 21000 }, true, 20000)).toBe(150);
  });

  it("returns 0 when wage exceeds ceiling (ineligible)", () => {
    expect(computeEsi({ enabled: true, ratePercent: 0.75, wageCeiling: 21000 }, true, 25000)).toBe(0);
  });
});

describe("PT slab resolution", () => {
  const slabs = [
    { minSalary: 0, maxSalary: 15000, ptAmount: 0 },
    { minSalary: 15001, maxSalary: 20000, ptAmount: 150 },
    { minSalary: 20001, maxSalary: null, ptAmount: 200 },
  ];

  it("below 15000 -> 0", () => {
    expect(computePt(slabs, true, 12000)).toBe(0);
  });

  it("15001-20000 -> 150", () => {
    expect(computePt(slabs, true, 18000)).toBe(150);
  });

  it("above 20001 -> 200", () => {
    expect(computePt(slabs, true, 25000)).toBe(200);
  });

  it("not applicable -> 0 regardless of slab", () => {
    expect(computePt(slabs, false, 25000)).toBe(0);
  });

  // PT is levied on the contracted Rate of Pay, not the absence-adjusted
  // earned salary. Verified against a real factory register (anonymized):
  //   Employee A - Rs.21,000/month, earned only Rs.10,161, still paid Rs.200
  //   Employee B - Rs.60,000/month, earned only Rs.13,548, still paid Rs.200
  // If PT were charged on earned salary both would have fallen in the Rs.0 slab.
  it("heavy absence drops earnings to 10,161 but PT still uses the 21,000 rate of pay", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 21000,
      monthlySalary: 21000,
      workingDays: 31,
      presentDays: 15,
      actualAbsentDays: 16,
      advanceAmount: 0,
      canteenCharges: 650,
      otDays: 0,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: slabs,
    });
    expect(Math.round(r.salaryAfterAbsence)).toBe(10161);
    expect(r.pt).toBe(200);
  });

  it("earnings of 13,548 would fall in the zero slab, but PT follows the 60,000 rate of pay", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 60000,
      monthlySalary: 60000,
      workingDays: 31,
      presentDays: 7,
      actualAbsentDays: 24,
      advanceAmount: 0,
      canteenCharges: 300,
      otDays: 0,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: slabs,
    });
    expect(Math.round(r.salaryAfterAbsence)).toBe(13548);
    expect(r.pt).toBe(200);
  });
});

describe("PF and ESI wage bases — PF prorated on Basic Salary, ESI on Salary After Absence", () => {
  const pfRule = { enabled: true, ratePercent: 12, wageCeiling: null };
  const esiRule = { enabled: true, ratePercent: 0.75, wageCeiling: 21000 };
  const bonusRule = { enabled: true, amount: 200 };

  it("PF drops proportionally under heavy absence, since it prorates Basic Salary by Payable Days", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 15000,
      monthlySalary: 21000, // Basic 15000 + HRA/Conveyance 6000
      workingDays: 31,
      presentDays: 15,
      actualAbsentDays: 16,
      advanceAmount: 0,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: true,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule,
      esiRule: null,
      ptSlabs: [],
    });
    expect(r.salaryAfterAbsence).toBeLessThan(15000); // earnings did drop
    expect(r.pf).toBe(871); // 15000 / 31 * 15 * 12% = 870.97 -> 871
  });

  it("ESI is charged on Salary After Absence, ignoring bonus and OT even when they'd push earnings over the ceiling", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 25,
      actualAbsentDays: 0,
      advanceAmount: 0,
      canteenCharges: 0,
      otDays: 5,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: true,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule,
      pfRule: null,
      esiRule,
      ptSlabs: [],
    });
    // Total Earnings (20000 + bonus + OT) exceeds the 21000 ESI ceiling, but ESI still
    // looks only at Salary After Absence (20000, under the ceiling) — proving bonus/OT
    // don't factor into the ESI wage base or its ceiling check.
    expect(r.totalEarnings).toBeGreaterThan(21000);
    expect(r.salaryAfterAbsence).toBe(20000);
    expect(r.esi).toBe(150); // 0.75% of 20000
  });
});

describe("round0 — whole rupee, matching the Register of Wages", () => {
  it("rounds a fraction to the nearest whole rupee", () => {
    expect(round0(38822.58)).toBe(38823);
    expect(round0(21983.87)).toBe(21984);
  });

  it("leaves whole rupees untouched — no snapping to a multiple of 10", () => {
    expect(round0(6695)).toBe(6695);
    expect(round0(3032)).toBe(3032);
    expect(round0(79166)).toBe(79166);
  });
});

// The whole point of whole-rupee rounding: a payslip must add up exactly, so
// the register can be reconciled against the spreadsheet line by line.
describe("register reconciles", () => {
  it("earnings and net are both whole rupees", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 41500,
      monthlySalary: 41500,
      workingDays: 31,
      presentDays: 29,
      actualAbsentDays: 2,
      advanceAmount: 0,
      canteenCharges: 950,
      otDays: 5,
      otherAmount: 0,
      paidLeaveApplicable: false,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: [{ minSalary: 20001, maxSalary: null, ptAmount: 200 }],
    });
    // Matches the spreadsheet: ROUND(41500/31,0) = 1339 daily, x5 OT = 6695.
    expect(r.dailyRate).toBe(1339);
    expect(r.otAmount).toBe(6695);
    expect(Number.isInteger(r.totalEarnings)).toBe(true);

    // 38822.58 + 6695 - 1150 = 44367.58 -> 44368, not 44370.
    expect(r.netSalary).toBe(44368);
    expect(r.netSalary).toBe(r.totalEarnings - r.totalDeductions);
  });

  it("rounds the net to the nearest rupee: 50 paise or more up, less than 50 down", () => {
    expect(computeNetSalary(437.67, 0, 0)).toBe(438);
    expect(computeNetSalary(437.5, 0, 0)).toBe(438);
    expect(computeNetSalary(437.49, 0, 0)).toBe(437);
    expect(computeNetSalary(3704, 0, 0)).toBe(3704);
    expect(computeNetSalary(0, 0, 0)).toBe(0);
  });

  it("rounds the net once, from exact earnings, not from rounded ones", () => {
    // 999.6 - 0.3 = 999.3 -> 999; rounding earnings to 1000 first would give 1000.
    expect(computeNetSalary(999.6, 0.3, 0)).toBe(999);
  });
});

describe("OT / Late Hours — verified against a real Register of Wages sheet (values anonymized)", () => {
  it("daily rate = ROUND(Total Pay / Working Days), matching the sheet's per-day reference column", () => {
    expect(computeDailyRate(79166, 31)).toBe(2554);
    expect(computeDailyRate(41500, 31)).toBe(1339);
    expect(computeDailyRate(23500, 31)).toBe(758);
    expect(computeDailyRate(45000, 31)).toBe(1452);
  });

  // Whole rupees, exactly as the sheet's Daily Rate x OT Days column computes
  // it — these previously snapped to 6700 and 3030 under nearest-10 rounding.
  it("5 OT days x Rs.1339 = 6695 exactly", () => {
    expect(computeOvertimeAmount(5, 1339)).toBe(6695);
  });

  it("4 OT days x Rs.758 = 3032 exactly", () => {
    expect(computeOvertimeAmount(4, 758)).toBe(3032);
  });

  it("5 OT days x Rs.758 = 3790", () => {
    expect(computeOvertimeAmount(5, 758)).toBe(3790);
  });

  it("half a day rounds to the nearest rupee", () => {
    expect(computeOvertimeAmount(0.5, 1339)).toBe(670); // 669.5 -> 670
  });

  it("0 OT days -> 0 amount", () => {
    expect(computeOvertimeAmount(0, 2554)).toBe(0);
  });
});

describe("calculateEmployeePayroll — end to end (spec sample payroll flow, section 70)", () => {
  const pfRule = { enabled: true, ratePercent: 12, wageCeiling: null };
  const esiRule = { enabled: true, ratePercent: 0.75, wageCeiling: 21000 };
  const ptSlabs = [
    { minSalary: 0, maxSalary: 15000, ptAmount: 0 },
    { minSalary: 15001, maxSalary: 20000, ptAmount: 150 },
    { minSalary: 20001, maxSalary: null, ptAmount: 200 },
  ];
  const bonusRule = { enabled: true, amount: 200 };

  it("Prakash: full attendance, gets bonus, PF+PT applicable", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 25,
      actualAbsentDays: 0,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      pfApplicable: true,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule,
      pfRule,
      esiRule,
      ptSlabs,
    });
    expect(r.salaryAfterAbsence).toBe(20000);
    expect(r.bonusEligible).toBe(true);
    expect(r.bonus).toBe(200);
    expect(r.totalEarnings).toBe(20200);
    expect(r.pf).toBe(2400);
    expect(r.pt).toBe(150); // 20000 salary base falls in the 15001-20000 slab
    expect(r.netSalary).toBe(20200 - 2400 - 150);
  });

  it("Ravi: 1 absence covered by paid leave, no deduction, no bonus", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 18000,
      monthlySalary: 18000,
      workingDays: 25,
      presentDays: 24,
      actualAbsentDays: 1,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule,
      pfRule,
      esiRule,
      ptSlabs,
    });
    expect(r.deductibleAbsentDays).toBe(0);
    expect(r.salaryAfterAbsence).toBe(18000);
    expect(r.bonusEligible).toBe(false);
    expect(r.bonus).toBe(0);
  });

  it("Suresh: 3 actual absences, 1 covered, 2 deductible", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 22,
      actualAbsentDays: 3,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule,
      pfRule,
      esiRule,
      ptSlabs,
    });
    expect(r.deductibleAbsentDays).toBe(2);
    expect(r.absenceDeduction).toBe(1600); // 20000/25 * 2
    expect(r.salaryAfterAbsence).toBe(18400);
  });

  it("advance reduces net salary directly", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 25,
      actualAbsentDays: 0,
      advanceAmount: 1000,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 0,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });
    expect(r.advance).toBe(1000);
    expect(r.netSalary).toBe(20000 - 1000);
  });

  it("otherAmount is added to the net as entered, not to earnings, whatever the attendance", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 22,
      actualAbsentDays: 3,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: 1000,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });
    // 3 actual absences, 1 covered by paid leave, 2 deductible -> payableDays = 23
    expect(r.payableDays).toBe(23);
    expect(r.otherAmount).toBe(1000);
    expect(r.totalEarnings).toBe(18400);
    expect(r.netSalary).toBe(19400);
  });

  // Reconciles with a printed register row (anonymized).
  it("matches the printed register: 47,700 - 950 + 5,301 OT + 439 other = 52,490", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 53000,
      monthlySalary: 53000,
      workingDays: 30,
      presentDays: 27,
      actualAbsentDays: 3,
      advanceAmount: 0,
      paidLeaveApplicable: false,
      canteenCharges: 750,
      otDays: 3,
      otherAmount: 439,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: true,
      bonusApplicable: false,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs,
    });
    expect(r.salaryAfterAbsence).toBe(47700);
    expect(r.otAmount).toBe(5301);
    expect(r.totalEarnings).toBe(53001);
    expect(r.totalDeductions).toBe(950);
    expect(r.netSalary).toBe(52490);
  });

  it("a negative otherAmount is deducted from the net, leaving earnings and deductions alone", () => {
    const r = calculateEmployeePayroll({
      basicSalary: 20000,
      monthlySalary: 20000,
      workingDays: 25,
      presentDays: 25,
      actualAbsentDays: 0,
      advanceAmount: 0,
      paidLeaveApplicable: true,
      canteenCharges: 0,
      otDays: 0,
      otherAmount: -500,
      pfApplicable: false,
      esiApplicable: false,
      ptApplicable: false,
      bonusApplicable: true,
      attendanceRecorded: true,
      bonusRule: null,
      pfRule: null,
      esiRule: null,
      ptSlabs: [],
    });
    expect(r.otherAmount).toBe(-500);
    expect(r.totalEarnings).toBe(20000);
    expect(r.totalDeductions).toBe(0);
    expect(r.netSalary).toBe(19500);
  });

  it("rejects negative advance", () => {
    expect(() =>
      calculateEmployeePayroll({
        basicSalary: 20000,
        monthlySalary: 20000,
        workingDays: 25,
        presentDays: 25,
        actualAbsentDays: 0,
        advanceAmount: -1,
        paidLeaveApplicable: true,
        canteenCharges: 0,
        otDays: 0,
      otherAmount: 0,
        pfApplicable: false,
        esiApplicable: false,
        ptApplicable: false,
        bonusApplicable: true,
        attendanceRecorded: true,
          bonusRule: null,
        pfRule: null,
        esiRule: null,
        ptSlabs: [],
        })
    ).toThrow(PayrollValidationError);
  });
});
