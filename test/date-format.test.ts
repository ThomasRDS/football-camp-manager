import assert from "node:assert/strict";
import { test } from "node:test";
import { formatGermanDate, germanCalendarDate } from "../src/date-format";

test("German date formatting uses day-month-year order and leading zeroes", () => {
  assert.equal(formatGermanDate("2026-07-04"), "04.07.2026");
});

test("German calendar dates use the Europe/Berlin day around UTC midnight", () => {
  assert.equal(germanCalendarDate(new Date("2026-12-31T23:30:00.000Z")), "2027-01-01");
});
