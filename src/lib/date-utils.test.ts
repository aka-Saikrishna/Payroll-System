import { describe, it, expect } from "vitest";
import { formatRegisterDate, parseDateInput } from "./date-utils";

describe("Date of Payment on the register", () => {
  it("prints the picked date as dd.mm.yyyy", () => {
    expect(formatRegisterDate(parseDateInput("2026-12-10")!)).toBe("10.12.2026");
    expect(formatRegisterDate(parseDateInput("2027-01-01")!)).toBe("01.01.2027");
  });

  it("uses the date in India for a timestamp", () => {
    expect(formatRegisterDate(new Date("2026-12-09T20:00:00Z"))).toBe("10.12.2026");
  });

  it("rejects anything that is not a real date", () => {
    for (const bad of ["", "10.12.2026", "2026-02-30", "2026-13-01", "abc"]) expect(parseDateInput(bad)).toBeNull();
  });
});
