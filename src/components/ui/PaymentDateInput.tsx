"use client";

/** The Date of Payment printed on the exported register. Not saved anywhere. */
export function PaymentDateInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label
      className="flex items-center gap-2 text-xs font-medium text-navy-600 whitespace-nowrap"
      title="Printed in the Excel's Date of Payment column. Left empty, the finalized date is used."
    >
      Date of Payment
      <input type="date" className="input w-auto" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
