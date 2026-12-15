import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describeOfficeHours,
  formatDays,
  normalizeOfficeHours,
  weeklyHoursOf,
} from "./workSchedule";

const ok = { days: [5, 1, 2, 3, 4, 1], start: "08:00", end: "17:00", timeZone: "America/Chicago", note: "  lunch 12-1 " };

describe("normalizeOfficeHours", () => {
  it("sorts and de-duplicates days and trims the note", () => {
    const r = normalizeOfficeHours(ok);
    assert.ok("value" in r);
    assert.deepEqual(r.value.days, [1, 2, 3, 4, 5]);
    assert.equal(r.value.note, "lunch 12-1");
  });

  it("allows hours that run past midnight", () => {
    assert.ok("value" in normalizeOfficeHours({ ...ok, start: "21:00", end: "06:00" }));
  });

  it("refuses bad input", () => {
    assert.ok("error" in normalizeOfficeHours({ ...ok, days: [] }));
    assert.ok("error" in normalizeOfficeHours({ ...ok, days: [7] }));
    assert.ok("error" in normalizeOfficeHours({ ...ok, start: "8:00" }));
    assert.ok("error" in normalizeOfficeHours({ ...ok, end: "24:00" }));
    assert.ok("error" in normalizeOfficeHours({ ...ok, end: "08:00" }));
    assert.ok("error" in normalizeOfficeHours({ ...ok, timeZone: "Mars/Base" }));
    assert.ok("error" in normalizeOfficeHours(null));
  });
});

describe("formatDays", () => {
  it("collapses runs of three or more days", () => {
    assert.equal(formatDays([1, 2, 3, 4, 5]), "Mon–Fri");
    assert.equal(formatDays([1, 3, 5]), "Mon, Wed, Fri");
    assert.equal(formatDays([1, 2, 3, 5]), "Mon–Wed, Fri");
    assert.equal(formatDays([1, 2]), "Mon, Tue");
  });
});

describe("describeOfficeHours", () => {
  it("is readable in the activity log", () => {
    const r = normalizeOfficeHours(ok);
    assert.ok("value" in r);
    assert.equal(describeOfficeHours(r.value), "Mon–Fri 08:00–17:00 (America/Chicago)");
    assert.equal(describeOfficeHours(null), "none");
  });
});

describe("weeklyHoursOf", () => {
  const base = { days: [1, 2, 3, 4, 5], start: "08:00", end: "17:00", timeZone: "America/Chicago", note: null };
  it("adds up the week", () => {
    assert.equal(weeklyHoursOf(base), 45);
    assert.equal(weeklyHoursOf({ ...base, start: "09:00", end: "13:00" }), 20);
  });
  it("counts overnight shifts", () => {
    assert.equal(weeklyHoursOf({ ...base, start: "21:00", end: "06:00" }), 45);
  });
  it("stays within 1-60", () => {
    assert.equal(weeklyHoursOf({ ...base, days: [0, 1, 2, 3, 4, 5, 6] }), 60);
    assert.equal(weeklyHoursOf({ ...base, days: [1], start: "09:00", end: "09:15" }), 1);
  });
  it("is null without usable hours", () => {
    assert.equal(weeklyHoursOf(null), null);
    assert.equal(weeklyHoursOf({ ...base, days: [] }), null);
  });
});
