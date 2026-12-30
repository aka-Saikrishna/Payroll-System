import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { buildRegisterOfWagesWorkbook, RegisterRow } from "./registerExport";

const row: RegisterRow = {
  slNo: 1, employeeCode: "E1", name: "WORKER A", basicSalary: 150000, hra: 0, conveyance: 0, totalPay: 150000,
  daysWorked: 30, daysAbsent: 0, totalGrossSalary: 150000, pf: 0, esi: 0, pt: 200, advance: 0, canteenCharges: 0,
  totalDeductions: 200, otAmount: 0, otherAmount: 0, bonus: 0, netSalaryPaid: 149800, netSalaryUnrounded: 149800,
  dateOfPayment: "10.12.2026",
};

async function build(rows: RegisterRow[], matchPrintedRegister: boolean) {
  const buffer = await buildRegisterOfWagesWorkbook(
    {
      companyName: "X", address: "", managerName: "", statutoryRef: "", year: 2026, month: 11,
      showCanteen: matchPrintedRegister, matchPrintedRegister,
    },
    rows
  );
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheet = workbook.worksheets[0];
  return { sheet, headings: (sheet.getRow(7).values as string[]).slice(1) };
}

// Column order of the factory's printed register, left to right.
const PRINTED = [
  "Sl. No", "Name of the Worker", "Basic Salary", "HRA", "Conveyance", "Total", "No. of days Worked",
  "No. of days absent", "Total Gross Salary", "Provident Fund", "ESI Contribution", "Professional Tax", "Advance",
  "Canteen Charges", "Total", "Over-Time / Late Hours", "Other Amount", "Net Salary Paid", "Signature",
  "Date of Payment", "Remarks",
];

describe("Register of Wages export", () => {
  it("VPPL has exactly the printed register's columns, even in a month with no OT or other amount", async () => {
    const { sheet, headings } = await build([row], true);
    expect(headings).toEqual(PRINTED);
    expect(sheet.rowCount).toBe(8); // ends at the last worker: no totals rows
  });

  it("VPPL adds the bonus column when a bonus was paid, so the row still adds up to its net", async () => {
    const { headings } = await build([{ ...row, bonus: 200 }], true);
    expect(headings.filter((h) => !PRINTED.includes(h))).toEqual(["Attendance Bonus"]);
  });

  it("VPFL keeps its own layout", async () => {
    const { sheet, headings } = await build([row], false);
    expect(headings).toContain("Attendance Bonus");
    expect(headings).toContain("Net Salary (Unrounded)");
    expect(headings).not.toContain("Canteen Charges");
    expect(sheet.rowCount).toBe(10);
  });
});
