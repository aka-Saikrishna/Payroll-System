-- AlterTable: manual row order for the salary sheet, set by dragging.
-- Defaults to 0 so every existing employee ties and falls back to the
-- employeeCode ordering they already had.
ALTER TABLE "employees" ADD COLUMN "displayOrder" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "employees_company_displayOrder_idx" ON "employees"("company", "displayOrder");
