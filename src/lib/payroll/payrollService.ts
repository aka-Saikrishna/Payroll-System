import { prisma } from "@/lib/prisma";
import { Prisma, PayrollStatus } from "@prisma/client";
import { computeCalendarBreakdown } from "./period";
import { resolveApplicableRule, resolveApplicablePtSlabs } from "./rules";
import {
  calculateEmployeePayroll,
  computePresentDaysFromAbsences,
  computeOvertimeAmount,
  computeProratedOtherAmount,
  round0,
  round10,
} from "./engine";
import { writeAuditLog } from "@/lib/audit";
import { ApiError } from "@/lib/api-helpers";

function toNum(d: Prisma.Decimal | number | null | undefined): number {
  if (d == null) return 0;
  return typeof d === "number" ? d : Number(d);
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Looks up a payroll period by id, throwing a clean user-facing error
 * instead of Prisma's raw "No PayrollPeriod found" message if it no
 * longer exists (e.g. the browser held a stale id from before the
 * period was reset/regenerated).
 */
async function findPeriodOrThrow(payrollPeriodId: string) {
  const period = await prisma.payrollPeriod.findUnique({ where: { id: payrollPeriodId } });
  if (!period) {
    throw new ApiError(404, "This payroll period could not be found. Please refresh the page and try again.");
  }
  return period;
}

/**
 * Cash/cheque split for disbursing Net Salary. Defaults to fully cash.
 * If a cheque amount was already set on a prior generation/recalculation,
 * it's preserved (clamped to the new Net Salary) instead of being reset,
 * so a routine attendance edit doesn't wipe out someone's payment split.
 */
function computePaymentSplit(netSalary: number, existingChequeAmount: number | null) {
  const chequeAmount = round2(Math.min(Math.max(existingChequeAmount ?? 0, 0), netSalary));
  const cashAmount = round2(netSalary - chequeAmount);
  return { cashAmount, chequeAmount };
}

async function loadRuleSet(asOf: Date) {
  const [pfRules, esiRules, ptRules, bonusRules] = await Promise.all([
    prisma.pfRule.findMany(),
    prisma.esiRule.findMany(),
    prisma.ptRule.findMany(),
    prisma.bonusRule.findMany(),
  ]);

  const pfRule = resolveApplicableRule(
    pfRules.map((r) => ({ ...r, ratePercent: toNum(r.ratePercent), wageCeiling: r.wageCeiling != null ? toNum(r.wageCeiling) : null })),
    asOf
  );
  const esiRule = resolveApplicableRule(
    esiRules.map((r) => ({ ...r, ratePercent: toNum(r.ratePercent), wageCeiling: r.wageCeiling != null ? toNum(r.wageCeiling) : null })),
    asOf
  );
  const bonusRule = resolveApplicableRule(
    bonusRules.map((r) => ({ ...r, amount: toNum(r.amount) })),
    asOf
  );
  const ptSlabs = resolveApplicablePtSlabs(
    ptRules.map((r) => ({
      ...r,
      minSalary: toNum(r.minSalary),
      maxSalary: r.maxSalary != null ? toNum(r.maxSalary) : null,
      ptAmount: toNum(r.ptAmount),
    })),
    asOf
  ).sort((a, b) => toNum(a.minSalary) - toNum(b.minSalary));

  return { pfRule, esiRule, ptSlabs, bonusRule };
}

async function computeAttendanceCounts(employeeId: string, monthStart: Date, monthEnd: Date) {
  const records = await prisma.attendance.findMany({
    where: { employeeId, attendanceDate: { gte: monthStart, lte: monthEnd } },
  });
  const actualAbsentDays = records.filter((r) => r.status === "ABSENT").length;
  // A month with no rows at all is not the same as a month with no absences.
  return { actualAbsentDays, attendanceRecorded: records.length > 0 };
}

async function computeAdvanceAmount(employeeId: string, payrollPeriodId: string, monthStart: Date, monthEnd: Date) {
  const advances = await prisma.salaryAdvance.findMany({
    where: {
      employeeId,
      OR: [{ payrollPeriodId }, { payrollPeriodId: null, advanceDate: { gte: monthStart, lte: monthEnd } }],
    },
  });
  return advances.reduce((sum, a) => sum + toNum(a.amount), 0);
}

export async function generatePayrollForPeriod(payrollPeriodId: string, userId: string | null, company: string = "VPPL") {
  const period = await findPeriodOrThrow(payrollPeriodId);
  if (period.status === "FINALIZED") {
    throw new ApiError(409, "Payroll period is finalized. Reopen it before regenerating.");
  }

  const monthStart = new Date(Date.UTC(period.year, period.month - 1, 1));
  const monthEnd = new Date(Date.UTC(period.year, period.month, 0));

  const [employees, ruleSet, allAttendance, allAdvances, allExisting] = await Promise.all([
    prisma.employee.findMany({
      where: { status: "ACTIVE", company },
      include: { salaryConfig: true },
    }),
    loadRuleSet(monthEnd),
    prisma.attendance.findMany({
      where: { attendanceDate: { gte: monthStart, lte: monthEnd }, employee: { status: "ACTIVE", company } },
      select: { employeeId: true, status: true },
    }),
    prisma.salaryAdvance.findMany({
      where: {
        employee: { status: "ACTIVE", company },
        OR: [{ payrollPeriodId }, { payrollPeriodId: null, advanceDate: { gte: monthStart, lte: monthEnd } }],
      },
      select: { employeeId: true, amount: true },
    }),
    prisma.payrollRecord.findMany({
      where: { payrollPeriodId, employee: { status: "ACTIVE", company } },
      select: { employeeId: true, chequeAmount: true, canteenCharges: true, otDays: true, otherAmount: true },
    }),
  ]);

  const attendanceByEmployee = new Map<string, number>();
  // Employees with any row at all this month. Distinct from having zero
  // absences: a month nobody keyed also has zero absences, and must not read
  // as perfect attendance for bonus purposes.
  const attendanceRecordedFor = new Set<string>();
  for (const rec of allAttendance) {
    attendanceRecordedFor.add(rec.employeeId);
    if (rec.status === "ABSENT") {
      attendanceByEmployee.set(rec.employeeId, (attendanceByEmployee.get(rec.employeeId) ?? 0) + 1);
    }
  }

  const advanceByEmployee = new Map<string, number>();
  for (const adv of allAdvances) {
    advanceByEmployee.set(adv.employeeId, (advanceByEmployee.get(adv.employeeId) ?? 0) + toNum(adv.amount));
  }

  const existingByEmployee = new Map(allExisting.map((e) => [e.employeeId, e]));

  const upserts: Prisma.PrismaPromise<unknown>[] = [];
  let processed = 0;

  for (const employee of employees) {
    if (!employee.salaryConfig) continue;

    const actualAbsentDays = attendanceByEmployee.get(employee.id) ?? 0;
    const advanceAmount = advanceByEmployee.get(employee.id) ?? 0;
    const existing = existingByEmployee.get(employee.id);

    const result = calculateEmployeePayroll({
      basicSalary: toNum(employee.salaryConfig.basicSalary),
      monthlySalary: toNum(employee.salaryConfig.monthlySalary),
      workingDays: period.workingDays,
      presentDays: computePresentDaysFromAbsences(period.workingDays, actualAbsentDays),
      actualAbsentDays,
      advanceAmount,
      canteenCharges: existing ? toNum(existing.canteenCharges) : 0,
      otDays: existing ? toNum(existing.otDays) : 0,
      otherAmount: existing ? toNum(existing.otherAmount) : 0,
      paidLeaveApplicable: employee.salaryConfig.paidLeaveApplicable,
      pfApplicable: employee.salaryConfig.pfApplicable,
      esiApplicable: employee.salaryConfig.esiApplicable,
      ptApplicable: employee.salaryConfig.ptApplicable,
      bonusApplicable: employee.salaryConfig.bonusApplicable,
      attendanceRecorded: attendanceRecordedFor.has(employee.id),
      bonusRule: period.bonusEnabled ? ruleSet.bonusRule : null,
      pfRule: ruleSet.pfRule,
      esiRule: ruleSet.esiRule,
      ptSlabs: ruleSet.ptSlabs,
    });

    const { cashAmount, chequeAmount } = computePaymentSplit(result.netSalary, existing ? toNum(existing.chequeAmount) : null);

    const salarySnapshot = {
      basicSalary: employee.salaryConfig.basicSalary,
      hra: employee.salaryConfig.hra,
      conveyance: employee.salaryConfig.conveyance,
      monthlySalary: employee.salaryConfig.monthlySalary,
    };

    const recordData = {
      ...salarySnapshot,
      workingDays: result.workingDays,
      presentDays: result.presentDays,
      actualAbsentDays: result.actualAbsentDays,
      paidLeave: result.paidLeave,
      paidLeaveUsed: result.paidLeaveUsed,
      deductibleAbsentDays: result.deductibleAbsentDays,
      payableDays: result.payableDays,
      absenceDeduction: result.absenceDeduction,
      salaryAfterAbsence: result.salaryAfterAbsence,
      bonusEligible: result.bonusEligible,
      bonus: result.bonus,
      dailyRate: result.dailyRate,
      otDays: result.otDays,
      otAmount: result.otAmount,
      totalEarnings: result.totalEarnings,
      esi: result.esi,
      pf: result.pf,
      pt: result.pt,
      advance: result.advance,
      canteenCharges: result.canteenCharges,
      totalDeductions: result.totalDeductions,
      netSalary: result.netSalary,
      cashAmount,
      chequeAmount,
      appliedPfRateId: ruleSet.pfRule?.id ?? null,
      appliedEsiRuleId: ruleSet.esiRule?.id ?? null,
      appliedBonusRuleId: ruleSet.bonusRule?.id ?? null,
      status: "REVIEW" as PayrollStatus,
    };

    upserts.push(
      prisma.payrollRecord.upsert({
        where: { payrollPeriodId_employeeId: { payrollPeriodId, employeeId: employee.id } },
        create: { payrollPeriodId, employeeId: employee.id, ...recordData },
        update: recordData,
      })
    );
    processed++;
  }

  // Employees deactivated after a previous run still have a record on this
  // period; the upserts above only cover the active roster, so clear them out.
  upserts.push(
    prisma.payrollRecord.deleteMany({
      where: { payrollPeriodId, employee: { status: "INACTIVE", company } },
    })
  );
  upserts.push(prisma.payrollPeriod.update({ where: { id: payrollPeriodId }, data: { status: "REVIEW" } }));
  await prisma.$transaction(upserts);

  writeAuditLog({
    userId,
    action: "PAYROLL_GENERATED",
    entity: "PayrollPeriod",
    entityId: payrollPeriodId,
    newValue: { employeesProcessed: processed },
  });

  return { employeesProcessed: processed };
}

export async function recalculateSingleEmployeePayroll(payrollPeriodId: string, employeeId: string, userId: string | null) {
  const [period, employee] = await Promise.all([
    findPeriodOrThrow(payrollPeriodId),
    prisma.employee.findUnique({ where: { id: employeeId }, include: { salaryConfig: true } }),
  ]);
  if (period.status === "FINALIZED") {
    throw new ApiError(409, "Payroll period is finalized. Reopen it before recalculating.");
  }
  if (!employee) throw new ApiError(404, "This employee could not be found. Please refresh the page and try again.");
  if (!employee.salaryConfig) throw new ApiError(400, "Employee has no payroll configuration");

  const monthStart = new Date(Date.UTC(period.year, period.month - 1, 1));
  const monthEnd = new Date(Date.UTC(period.year, period.month, 0));

  const [ruleSet, { actualAbsentDays, attendanceRecorded }, advanceAmount, existing] = await Promise.all([
    loadRuleSet(monthEnd),
    computeAttendanceCounts(employeeId, monthStart, monthEnd),
    computeAdvanceAmount(employeeId, payrollPeriodId, monthStart, monthEnd),
    prisma.payrollRecord.findUnique({
      where: { payrollPeriodId_employeeId: { payrollPeriodId, employeeId } },
      select: { chequeAmount: true, canteenCharges: true, otDays: true, otherAmount: true },
    }),
  ]);

  const result = calculateEmployeePayroll({
    basicSalary: toNum(employee.salaryConfig.basicSalary),
    monthlySalary: toNum(employee.salaryConfig.monthlySalary),
    workingDays: period.workingDays,
    presentDays: computePresentDaysFromAbsences(period.workingDays, actualAbsentDays),
    actualAbsentDays,
    advanceAmount,
    canteenCharges: existing ? toNum(existing.canteenCharges) : 0,
    otDays: existing ? toNum(existing.otDays) : 0,
    otherAmount: existing ? toNum(existing.otherAmount) : 0,
    paidLeaveApplicable: employee.salaryConfig.paidLeaveApplicable,
    pfApplicable: employee.salaryConfig.pfApplicable,
    esiApplicable: employee.salaryConfig.esiApplicable,
    ptApplicable: employee.salaryConfig.ptApplicable,
    bonusApplicable: employee.salaryConfig.bonusApplicable,
    attendanceRecorded,
    bonusRule: period.bonusEnabled ? ruleSet.bonusRule : null,
    pfRule: ruleSet.pfRule,
    esiRule: ruleSet.esiRule,
    ptSlabs: ruleSet.ptSlabs,
  });

  const { cashAmount, chequeAmount } = computePaymentSplit(result.netSalary, existing ? toNum(existing.chequeAmount) : null);

  const salarySnapshot = {
    basicSalary: employee.salaryConfig.basicSalary,
    hra: employee.salaryConfig.hra,
    conveyance: employee.salaryConfig.conveyance,
    monthlySalary: employee.salaryConfig.monthlySalary,
  };

  const rawOtherAmount = existing ? toNum(existing.otherAmount) : 0;
  const record = await prisma.payrollRecord.upsert({
    where: { payrollPeriodId_employeeId: { payrollPeriodId, employeeId } },
    create: {
      payrollPeriodId,
      employeeId,
      ...salarySnapshot,
      ...result,
      otherAmount: rawOtherAmount,
      cashAmount,
      chequeAmount,
      appliedPfRateId: ruleSet.pfRule?.id ?? null,
      appliedEsiRuleId: ruleSet.esiRule?.id ?? null,
      appliedBonusRuleId: ruleSet.bonusRule?.id ?? null,
      status: "REVIEW",
    },
    update: {
      ...salarySnapshot,
      ...result,
      otherAmount: rawOtherAmount,
      cashAmount,
      chequeAmount,
      appliedPfRateId: ruleSet.pfRule?.id ?? null,
      appliedEsiRuleId: ruleSet.esiRule?.id ?? null,
      appliedBonusRuleId: ruleSet.bonusRule?.id ?? null,
    },
  });

  writeAuditLog({
    userId,
    action: "PAYROLL_RECALCULATED",
    entity: "PayrollRecord",
    entityId: record.id,
    newValue: { netSalary: result.netSalary },
  });

  return record;
}

/**
 * Edits the manually-entered Canteen Charges and OT Days on an already
 * generated payroll record, recomputing OT Amount / Total Earnings / Total
 * Deductions / Net Salary (and re-clamping the cash/cheque split) without
 * needing to reload attendance or rules, since none of those changed.
 */
export async function updatePayrollExtras(
  payrollRecordId: string,
  extras: { canteenCharges: number; otDays: number; otherAmount: number },
  userId: string | null
) {
  if (extras.canteenCharges < 0) throw new ApiError(400, "Canteen charges cannot be negative");
  if (extras.otDays < 0) throw new ApiError(400, "OT days cannot be negative");
  if (extras.otherAmount < 0) throw new ApiError(400, "Other amount cannot be negative");

  const record = await prisma.payrollRecord.findUnique({
    where: { id: payrollRecordId },
    include: { payrollPeriod: true },
  });
  if (!record) throw new ApiError(404, "Payroll record not found");
  if (record.payrollPeriod.status === "FINALIZED") {
    throw new ApiError(409, "Payroll is finalized. Reopen the period before editing.");
  }

  const otAmount = computeOvertimeAmount(extras.otDays, toNum(record.dailyRate));
  const workingDays = record.workingDays;
  const payableDays = record.payableDays;
  const otherAmount = computeProratedOtherAmount(extras.otherAmount, workingDays, payableDays);
  // Bonus is rule-awarded, never edited here — carry the stored value through.
  const bonus = toNum(record.bonus);
  const totalEarnings = round0(toNum(record.salaryAfterAbsence) + bonus + otAmount + otherAmount);
  const totalDeductions = round2(
    toNum(record.esi) + toNum(record.pf) + toNum(record.pt) + toNum(record.advance) + extras.canteenCharges
  );
  const netSalary = round10(totalEarnings - totalDeductions);
  const { cashAmount, chequeAmount } = computePaymentSplit(netSalary, toNum(record.chequeAmount));

  const updated = await prisma.payrollRecord.update({
    where: { id: payrollRecordId },
    data: {
      otDays: extras.otDays,
      otAmount,
      otherAmount: extras.otherAmount,
      canteenCharges: extras.canteenCharges,
      totalEarnings,
      totalDeductions,
      netSalary,
      cashAmount,
      chequeAmount,
    },
  });

  writeAuditLog({
    userId,
    action: "PAYROLL_EXTRAS_UPDATED",
    entity: "PayrollRecord",
    entityId: record.id,
    oldValue: { canteenCharges: record.canteenCharges, otDays: record.otDays },
    newValue: extras,
  });

  return updated;
}

export async function finalizePayrollPeriod(payrollPeriodId: string, userId: string) {
  const period = await findPeriodOrThrow(payrollPeriodId);
  if (period.status === "FINALIZED") throw new ApiError(409, "Already finalized");

  await prisma.$transaction([
    // Deactivated employees are hidden from an open sheet but their row may
    // still exist. Clear it before locking, otherwise finalizing would bring
    // them back into a period that is no longer filtered.
    prisma.payrollRecord.deleteMany({ where: { payrollPeriodId, employee: { status: "INACTIVE" } } }),
    prisma.payrollRecord.updateMany({ where: { payrollPeriodId }, data: { status: "FINALIZED" } }),
    prisma.payrollPeriod.update({
      where: { id: payrollPeriodId },
      data: { status: "FINALIZED", finalizedAt: new Date(), finalizedById: userId },
    }),
  ]);

  await writeAuditLog({ userId, action: "PAYROLL_FINALIZED", entity: "PayrollPeriod", entityId: payrollPeriodId });
}

export async function reopenPayrollPeriod(payrollPeriodId: string, userId: string, reason: string) {
  const period = await findPeriodOrThrow(payrollPeriodId);
  if (period.status !== "FINALIZED") throw new ApiError(409, "Only finalized payroll can be reopened");

  await prisma.$transaction([
    prisma.payrollRecord.updateMany({ where: { payrollPeriodId }, data: { status: "REVIEW" } }),
    prisma.payrollPeriod.update({
      where: { id: payrollPeriodId },
      data: { status: "REVIEW", finalizedAt: null, finalizedById: null },
    }),
  ]);

  await writeAuditLog({
    userId,
    action: "PAYROLL_REOPENED",
    entity: "PayrollPeriod",
    entityId: payrollPeriodId,
    newValue: { reason },
  });
}

export async function toggleBonusForPeriod(
  payrollPeriodId: string,
  enabled: boolean,
  userId: string | null
) {
  const period = await findPeriodOrThrow(payrollPeriodId);
  if (period.status === "FINALIZED") {
    throw new ApiError(409, "Payroll period is finalized. Reopen it before changing bonus.");
  }

  const records = await prisma.payrollRecord.findMany({
    // bonusEnabled belongs to the shared payroll period, not to a company.
    // Keep every organization's records consistent with that one switch.
    where: { payrollPeriodId, employee: { status: "ACTIVE" } },
    include: { employee: { include: { salaryConfig: true } } },
  });

  const monthStart = new Date(Date.UTC(period.year, period.month - 1, 1));
  const monthEnd = new Date(Date.UTC(period.year, period.month, 0));
  const [attendance, advances, ruleSet] = await Promise.all([
    records.length
      ? prisma.attendance.findMany({
        where: {
          employeeId: { in: records.map((record) => record.employeeId) },
          attendanceDate: { gte: monthStart, lte: monthEnd },
        },
        select: { employeeId: true, status: true },
      })
      : Promise.resolve([]),
    records.length
      ? prisma.salaryAdvance.findMany({
          where: {
            employeeId: { in: records.map((record) => record.employeeId) },
            OR: [
              { payrollPeriodId },
              { payrollPeriodId: null, advanceDate: { gte: monthStart, lte: monthEnd } },
            ],
          },
          select: { employeeId: true, amount: true },
        })
      : Promise.resolve([]),
    loadRuleSet(monthEnd),
  ]);
  const attendanceByEmployee = new Map<string, number>();
  const attendanceRecordedFor = new Set<string>();
  for (const row of attendance) {
    attendanceRecordedFor.add(row.employeeId);
    if (row.status === "ABSENT") {
      attendanceByEmployee.set(row.employeeId, (attendanceByEmployee.get(row.employeeId) ?? 0) + 1);
    }
  }

  const advanceByEmployee = new Map<string, number>();
  for (const advance of advances) {
    advanceByEmployee.set(
      advance.employeeId,
      (advanceByEmployee.get(advance.employeeId) ?? 0) + toNum(advance.amount)
    );
  }

  const updates: Prisma.PrismaPromise<unknown>[] = [];
  for (const record of records) {
    const salaryConfig = record.employee.salaryConfig;
    if (!salaryConfig) continue;
    const actualAbsentDays = attendanceByEmployee.get(record.employeeId) ?? 0;
    // The toggle can follow an attendance import without leaving the record's
    // displayed attendance and salary values out of sync with its bonus.
    const result = calculateEmployeePayroll({
      basicSalary: toNum(salaryConfig.basicSalary),
      monthlySalary: toNum(salaryConfig.monthlySalary),
      workingDays: period.workingDays,
      presentDays: computePresentDaysFromAbsences(period.workingDays, actualAbsentDays),
      actualAbsentDays,
      advanceAmount: advanceByEmployee.get(record.employeeId) ?? 0,
      canteenCharges: toNum(record.canteenCharges),
      otDays: toNum(record.otDays),
      otherAmount: toNum(record.otherAmount),
      paidLeaveApplicable: salaryConfig.paidLeaveApplicable,
      pfApplicable: salaryConfig.pfApplicable,
      esiApplicable: salaryConfig.esiApplicable,
      ptApplicable: salaryConfig.ptApplicable,
      bonusApplicable: salaryConfig.bonusApplicable,
      attendanceRecorded: attendanceRecordedFor.has(record.employeeId),
      bonusRule: enabled ? ruleSet.bonusRule : null,
      pfRule: ruleSet.pfRule,
      esiRule: ruleSet.esiRule,
      ptSlabs: ruleSet.ptSlabs,
    });
    const { cashAmount, chequeAmount } = computePaymentSplit(result.netSalary, toNum(record.chequeAmount));

    updates.push(
      prisma.payrollRecord.update({
        where: { id: record.id },
        data: {
          ...result,
          basicSalary: salaryConfig.basicSalary,
          hra: salaryConfig.hra,
          conveyance: salaryConfig.conveyance,
          monthlySalary: salaryConfig.monthlySalary,
          // The database keeps Other Salary as the raw monthly input; the
          // engine's result carries its attendance-prorated paid amount.
          otherAmount: record.otherAmount,
          cashAmount,
          chequeAmount,
          appliedPfRateId: ruleSet.pfRule?.id ?? null,
          appliedEsiRuleId: ruleSet.esiRule?.id ?? null,
          appliedBonusRuleId: ruleSet.bonusRule?.id ?? null,
        },
      })
    );
  }

  await prisma.$transaction([
    prisma.payrollPeriod.update({ where: { id: payrollPeriodId }, data: { bonusEnabled: enabled } }),
    ...updates,
  ]);

  writeAuditLog({
    userId,
    action: enabled ? "BONUS_ENABLED" : "BONUS_DISABLED",
    entity: "PayrollPeriod",
    entityId: payrollPeriodId,
    newValue: { enabled, recordsUpdated: records.length },
  });

  return { updated: records.length };
}

export { computeCalendarBreakdown };
