-- Other Amount moves from Total Earnings to a direct adjustment of the net.
-- It used to be stored as a monthly figure and pro-rated by attendance when
-- paid. Store what was actually paid instead, in whole rupees, and take it out
-- of totalEarnings. netSalary, cashAmount and chequeAmount are left untouched, so
-- nobody's pay changes. Expressions on the right read the pre-update row.
UPDATE "payroll_records"
SET
  "otherAmount" = CASE
    WHEN "workingDays" > 0 THEN ROUND("otherAmount" / "workingDays" * "payableDays", 0)
    ELSE "otherAmount"
  END,
  "totalEarnings" = ROUND("salaryAfterAbsence" + "bonus" + "otAmount", 0)
WHERE "otherAmount" <> 0;
