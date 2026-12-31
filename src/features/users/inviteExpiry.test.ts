import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";

const ENV: Record<string, string> = {};
for (const key of [
  "PORT",
  "NODE_ENV",
  "MONGODB_URI",
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "JWT_ACCESS_EXPIRES",
  "JWT_REFRESH_EXPIRES",
  "CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "RESEND_API_KEY",
  "ZOOM_ACCOUNT_ID",
  "ZOOM_CLIENT_ID",
  "ZOOM_CLIENT_SECRET",
  "COMPANY_TIMEZONE",
  "COMPANY_EMAIL",
  "COMPANY_NAME",
  "SENTRY_DSN",
  "ATS_FRONTEND_URL",
  "CRM_FRONTEND_URL",
  "API_PUBLIC_URL",
])
  ENV[key] = "test";
Object.assign(process.env, ENV);

import User from "./user.model";
import { inviteExpiry } from "./inviteExpiry";
import { renewInvite } from "./user.service";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const closeToAWeek = (d: Date) =>
  Math.abs(d.getTime() - Date.now() - WEEK) < 5000;

afterEach(() => mock.restoreAll());

test("an invite lasts seven days", () => {
  assert.ok(closeToAWeek(inviteExpiry()));
});

test("sending an invite again gives a new link and seven more days", async () => {
  const user = new User({
    firstName: "A",
    email: "a@example.test",
    roles: ["va"],
    appAccess: ["crm"],
    inviteToken: "old",
    inviteTokenExpires: new Date(0),
  });
  mock.method(User, "findById", async () => user);
  mock.method(user, "save", async () => user);

  const { inviteToken, isCrmOnly } = await renewInvite(String(user._id));

  assert.notEqual(inviteToken, "old");
  assert.equal(user.inviteToken, inviteToken);
  assert.ok(closeToAWeek(user.inviteTokenExpires as Date));
  assert.equal(isCrmOnly, true);
});
