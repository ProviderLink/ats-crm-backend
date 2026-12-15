import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  normalizeEmail,
  pickVaActiveEmail,
  resolveProvisionEmail,
} from "./vaEmail";

const personalOnly = { email: "Jane.Doe@Gmail.com", workEmail: null };
const withWork = { email: "jane.doe@gmail.com", workEmail: "Jane@AristaGroups.com" };
const crmLogin = (email: string, over: Partial<{ isActive: boolean; appAccess: string[] }> = {}) => ({
  email,
  isActive: true,
  appAccess: ["crm"],
  ...over,
});

describe("normalizeEmail", () => {
  it("trims and lowercases, and treats missing as empty", () => {
    assert.equal(normalizeEmail("  A@B.com "), "a@b.com");
    assert.equal(normalizeEmail(null), "");
    assert.equal(normalizeEmail(undefined), "");
  });
});

describe("pickVaActiveEmail", () => {
  it("uses the personal email when nothing else is set", () => {
    assert.equal(pickVaActiveEmail(personalOnly), "jane.doe@gmail.com");
  });

  it("uses the work email over the personal one before CRM access", () => {
    assert.equal(pickVaActiveEmail(withWork), "jane@aristagroups.com");
  });

  it("uses the CRM login once the VA has a working account", () => {
    // Login still on the personal email although a work email was added later.
    assert.equal(
      pickVaActiveEmail(withWork, crmLogin("jane.doe@gmail.com")),
      "jane.doe@gmail.com",
    );
  });

  it("ignores a revoked or deactivated CRM account", () => {
    assert.equal(
      pickVaActiveEmail(withWork, crmLogin("old@gmail.com", { isActive: false })),
      "jane@aristagroups.com",
    );
    assert.equal(
      pickVaActiveEmail(withWork, crmLogin("old@gmail.com", { appAccess: [] })),
      "jane@aristagroups.com",
    );
  });
});

describe("resolveProvisionEmail", () => {
  it("defaults to the work email, else the personal one", () => {
    assert.equal(resolveProvisionEmail(withWork, undefined), "jane@aristagroups.com");
    assert.equal(resolveProvisionEmail(personalOnly, ""), "jane.doe@gmail.com");
  });

  it("accepts either of the candidate's own addresses, any casing", () => {
    assert.equal(resolveProvisionEmail(withWork, "JANE.DOE@gmail.com"), "jane.doe@gmail.com");
    assert.equal(resolveProvisionEmail(withWork, "jane@aristagroups.com"), "jane@aristagroups.com");
  });

  it("refuses any other address", () => {
    assert.equal(resolveProvisionEmail(withWork, "someone@else.com"), null);
    assert.equal(resolveProvisionEmail(personalOnly, "jane@aristagroups.com"), null);
  });
});
