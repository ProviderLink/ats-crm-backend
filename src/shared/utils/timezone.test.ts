import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDateTimeWithZone, formatTimeZoneLabel } from "./timezone";

// 16:00Z in December = 10:00 AM CST; 15:00Z in July = 10:00 AM CDT.
const WINTER = new Date("2026-12-02T16:00:00Z");
const SUMMER = new Date("2026-07-02T15:00:00Z");

describe("formatDateTimeWithZone", () => {
  it("shows CST with its full name and UTC offset in winter", () => {
    assert.equal(
      formatDateTimeWithZone(WINTER, "America/Chicago"),
      "Wednesday, December 2, 2026 at 10:00 AM CST (Central Standard Time, UTC-6)",
    );
  });

  it("switches to CDT in summer (daylight saving)", () => {
    assert.equal(
      formatDateTimeWithZone(SUMMER, "America/Chicago"),
      "Thursday, July 2, 2026 at 10:00 AM CDT (Central Daylight Time, UTC-5)",
    );
  });

  it("accepts an ISO string", () => {
    assert.equal(
      formatDateTimeWithZone(WINTER.toISOString(), "America/Chicago"),
      formatDateTimeWithZone(WINTER, "America/Chicago"),
    );
  });

  it('drops a meaningless "GMT+8" abbreviation for zones without one', () => {
    assert.equal(
      formatDateTimeWithZone(WINTER, "Asia/Manila"),
      "Thursday, December 3, 2026 at 12:00 AM (Philippine Standard Time, UTC+8)",
    );
  });

  it("falls back to the default zone for an invalid zone instead of throwing", () => {
    assert.equal(
      formatDateTimeWithZone(WINTER, "Not/AZone"),
      formatDateTimeWithZone(WINTER, "America/Chicago"),
    );
  });

  it("returns a dash for an invalid date", () => {
    assert.equal(formatDateTimeWithZone("nope", "America/Chicago"), "—");
  });
});

describe("formatTimeZoneLabel", () => {
  it("labels UTC with a +0 offset", () => {
    assert.equal(
      formatTimeZoneLabel(WINTER, "UTC"),
      "(Coordinated Universal Time, UTC+0)",
    );
  });

  it("labels Eastern time across DST", () => {
    assert.equal(
      formatTimeZoneLabel(WINTER, "America/New_York"),
      "EST (Eastern Standard Time, UTC-5)",
    );
    assert.equal(
      formatTimeZoneLabel(SUMMER, "America/New_York"),
      "EDT (Eastern Daylight Time, UTC-4)",
    );
  });

  it("keeps half-hour offsets", () => {
    assert.equal(
      formatTimeZoneLabel(WINTER, "Asia/Kolkata"),
      "(India Standard Time, UTC+5:30)",
    );
  });
});
