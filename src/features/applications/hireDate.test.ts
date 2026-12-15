import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatHireDay, hireDayProblem, parseHireDay } from "./hireDate";

describe("parseHireDay", () => {
  it("stores a calendar day at noon UTC", () => {
    assert.equal(parseHireDay("2025-03-12")?.toISOString(), "2025-03-12T12:00:00.000Z");
  });

  it("refuses days that do not exist and other formats", () => {
    assert.equal(parseHireDay("2026-02-30"), null);
    assert.equal(parseHireDay("2026-13-01"), null);
    assert.equal(parseHireDay("12/03/2025"), null);
    assert.equal(parseHireDay("2025-03-12T00:00:00Z"), null);
  });
});

describe("hireDayProblem", () => {
  const now = new Date("2026-12-15T02:00:00Z");

  it("accepts past days and today", () => {
    assert.equal(hireDayProblem(parseHireDay("2024-01-01")!, now), null);
    assert.equal(hireDayProblem(parseHireDay("2026-12-15")!, now), null);
  });

  it("accepts tomorrow-in-UTC when it is already today somewhere", () => {
    // 22:00 UTC on the 15th is already the 16th in Dhaka.
    assert.equal(
      hireDayProblem(parseHireDay("2026-12-16")!, new Date("2026-12-15T22:00:00Z")),
      null,
    );
  });

  it("refuses future days and very old ones", () => {
    assert.match(hireDayProblem(parseHireDay("2026-12-20")!, now) ?? "", /future/);
    assert.match(hireDayProblem(parseHireDay("1999-12-31")!, now) ?? "", /past/);
  });
});

describe("formatHireDay", () => {
  it("prints the stored day", () => {
    assert.equal(formatHireDay(parseHireDay("2025-03-12")), "2025-03-12");
    assert.equal(formatHireDay(null), "none");
  });
});
