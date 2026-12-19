import { describe, expect, it } from "vitest";
import { signInErrorMessage } from "@/components/auth/sign-in-messages";
import { hasSessionCookie, isPublicPath } from "@/lib/session-cookie";
import {
  DOMAIN_REFUSED_MESSAGE,
  decideAccess,
  decideSignIn,
  endSessionTarget,
  isAllowedEmail,
  isAuthStubEnabled,
  parseAdminEmails,
  stubClaimsFor,
} from "@/server/sign-in-policy";

const workspace = (email: string) => ({ email, email_verified: true, hd: "properlypr.com" });

describe("decideSignIn (done rule 1: properlypr.com Google Workspace accounts only)", () => {
  it("accepts a verified properlypr.com Workspace account", () => {
    expect(decideSignIn(workspace("waleed@properlypr.com"))).toEqual({
      ok: true,
      email: "waleed@properlypr.com",
    });
  });

  it("lower-cases the accepted email", () => {
    expect(decideSignIn({ ...workspace("Hunza@ProperlyPR.com"), hd: "ProperlyPR.com" })).toEqual({
      ok: true,
      email: "hunza@properlypr.com",
    });
  });

  it("refuses a gmail.com account", () => {
    expect(decideSignIn({ email: "someone@gmail.com", email_verified: true })).toMatchObject({
      ok: false,
    });
  });

  it("refuses a gmail.com account even if it claims hd=properlypr.com", () => {
    expect(decideSignIn(workspace("someone@gmail.com"))).toMatchObject({ ok: false });
  });

  it("refuses someone@properlypr.com.evil.com", () => {
    expect(decideSignIn(workspace("someone@properlypr.com.evil.com"))).toMatchObject({ ok: false });
    expect(
      decideSignIn({
        email: "someone@properlypr.com.evil.com",
        email_verified: true,
        hd: "properlypr.com.evil.com",
      }),
    ).toMatchObject({ ok: false });
  });

  it.each([
    ["someone@notproperlypr.com"],
    ["someone@sub.properlypr.com"],
    ["a@b@properlypr.com"],
    ["@properlypr.com"],
    ["some one@properlypr.com"],
    ["properlypr.com"],
    [""],
  ])("refuses %j", (email) => {
    expect(decideSignIn(workspace(email))).toMatchObject({ ok: false });
  });

  it("refuses an unverified email", () => {
    expect(decideSignIn({ ...workspace("rep@properlypr.com"), email_verified: false })).toMatchObject(
      { ok: false },
    );
    expect(
      decideSignIn({ email: "rep@properlypr.com", hd: "properlypr.com" }),
    ).toMatchObject({ ok: false });
  });

  it("refuses a missing hd (a consumer Google account using a properlypr.com address)", () => {
    expect(decideSignIn({ email: "rep@properlypr.com", email_verified: true })).toMatchObject({
      ok: false,
    });
  });

  it("refuses a wrong hd", () => {
    expect(decideSignIn({ ...workspace("rep@properlypr.com"), hd: "evil.com" })).toMatchObject({
      ok: false,
    });
    expect(
      decideSignIn({ ...workspace("rep@properlypr.com"), hd: "properlypr.com.evil.com" }),
    ).toMatchObject({ ok: false });
  });

  it("refuses a missing profile or non-string email", () => {
    expect(decideSignIn(undefined)).toMatchObject({ ok: false });
    expect(decideSignIn(null)).toMatchObject({ ok: false });
    expect(decideSignIn({ email: 42, email_verified: true, hd: "properlypr.com" })).toMatchObject({
      ok: false,
    });
  });
});

describe("isAllowedEmail", () => {
  it("allows only @properlypr.com addresses", () => {
    expect(isAllowedEmail("rep@properlypr.com")).toBe(true);
    expect(isAllowedEmail("REP@PROPERLYPR.COM")).toBe(true);
    expect(isAllowedEmail("rep@gmail.com")).toBe(false);
    expect(isAllowedEmail("rep@properlypr.com.evil.com")).toBe(false);
    expect(isAllowedEmail(undefined)).toBe(false);
  });
});

describe("parseAdminEmails", () => {
  it("parses the user's three first admins", () => {
    expect([
      ...parseAdminEmails("waleed@properlypr.com,hunza@properlypr.com,social@properlypr.com"),
    ]).toEqual(["waleed@properlypr.com", "hunza@properlypr.com", "social@properlypr.com"]);
  });

  it("trims, lower-cases and drops anything that is not @properlypr.com", () => {
    expect([
      ...parseAdminEmails(" Waleed@ProperlyPR.com , someone@gmail.com;x@properlypr.com.evil.com\nhunza@properlypr.com,,"),
    ]).toEqual(["waleed@properlypr.com", "hunza@properlypr.com"]);
  });

  it("is empty when unset", () => {
    expect(parseAdminEmails(undefined).size).toBe(0);
    expect(parseAdminEmails("").size).toBe(0);
  });
});

describe("the e2e sign-in stub", () => {
  it("is on only with E2E_AUTH_STUB=1 outside production", () => {
    expect(isAuthStubEnabled({ NODE_ENV: "development", E2E_AUTH_STUB: "1" })).toBe(true);
    expect(isAuthStubEnabled({ NODE_ENV: "test", E2E_AUTH_STUB: "1" })).toBe(true);
    expect(isAuthStubEnabled({ NODE_ENV: "production", E2E_AUTH_STUB: "1" })).toBe(false);
    expect(isAuthStubEnabled({ NODE_ENV: "development" })).toBe(false);
    expect(isAuthStubEnabled({ NODE_ENV: "development", E2E_AUTH_STUB: "true" })).toBe(false);
  });

  it("gives stub sign-ins the claims Google would, so they face the same check", () => {
    expect(decideSignIn(stubClaimsFor("admin.e2e@properlypr.com"))).toMatchObject({ ok: true });
    expect(stubClaimsFor("someone@gmail.com").hd).toBeUndefined();
    expect(decideSignIn(stubClaimsFor("someone@gmail.com"))).toMatchObject({ ok: false });
    expect(decideSignIn(stubClaimsFor("someone@properlypr.com.evil.com"))).toMatchObject({
      ok: false,
    });
    expect(decideSignIn(stubClaimsFor(undefined))).toMatchObject({ ok: false });
  });
});

describe("decideAccess (the approval gate)", () => {
  const approvedRep = { role: "rep", status: "approved" } as const;
  const approvedAdmin = { role: "admin", status: "approved" } as const;

  it("sends a visitor without a session to sign in", () => {
    expect(decideAccess({ hasSession: false, user: null })).toBe("sign-in");
  });

  it("sends a pending user to /pending, even an admin", () => {
    expect(decideAccess({ hasSession: true, user: { role: "rep", status: "pending" } })).toBe(
      "pending",
    );
    expect(
      decideAccess({ hasSession: true, user: { role: "admin", status: "pending" } }, "admin"),
    ).toBe("pending");
  });

  it("ends the session of a disabled or removed user", () => {
    expect(decideAccess({ hasSession: true, user: { role: "admin", status: "disabled" } })).toBe(
      "end-session",
    );
    expect(decideAccess({ hasSession: true, user: null })).toBe("end-session");
  });

  it("lets approved users in, and only admins into admin functions", () => {
    expect(decideAccess({ hasSession: true, user: approvedRep })).toBe("allow");
    expect(decideAccess({ hasSession: true, user: approvedAdmin })).toBe("allow");
    expect(decideAccess({ hasSession: true, user: approvedRep }, "admin")).toBe("forbidden");
    expect(decideAccess({ hasSession: true, user: approvedAdmin }, "admin")).toBe("allow");
  });
});

describe("endSessionTarget (GET /auth/end-session)", () => {
  it("signs out a disabled user with the disabled message", () => {
    expect(
      endSessionTarget({ hasSession: true, user: { role: "admin", status: "disabled" } }),
    ).toEqual({ signOutTo: "/sign-in?error=disabled" });
  });

  it("signs out a session whose user no longer exists with the removed message", () => {
    expect(endSessionTarget({ hasSession: true, user: null })).toEqual({
      signOutTo: "/sign-in?error=removed",
    });
  });

  it("never signs out an approved or pending user, or anyone signed out", () => {
    expect(
      endSessionTarget({ hasSession: true, user: { role: "rep", status: "approved" } }),
    ).toEqual({ redirectTo: "/today" });
    expect(
      endSessionTarget({ hasSession: true, user: { role: "rep", status: "pending" } }),
    ).toEqual({ redirectTo: "/pending" });
    expect(endSessionTarget({ hasSession: false, user: null })).toEqual({ redirectTo: "/sign-in" });
  });

  it("uses error codes the sign-in page explains", () => {
    expect(signInErrorMessage("disabled")).toMatch(/disabled/);
    expect(signInErrorMessage("removed")).toMatch(/no longer exists/);
  });
});

describe("proxy helpers", () => {
  it("recognises Auth.js session cookies, chunked or secure", () => {
    expect(hasSessionCookie(["authjs.session-token"])).toBe(true);
    expect(hasSessionCookie(["__Secure-authjs.session-token"])).toBe(true);
    expect(hasSessionCookie(["other", "authjs.session-token.0"])).toBe(true);
    expect(hasSessionCookie(["authjs.csrf-token", "authjs.callback-url"])).toBe(false);
    expect(hasSessionCookie([])).toBe(false);
  });

  it("treats sign-in, pending and auth routes as public, sections as private", () => {
    expect(isPublicPath("/sign-in")).toBe(true);
    expect(isPublicPath("/pending")).toBe(true);
    expect(isPublicPath("/api/auth/callback/google")).toBe(true);
    expect(isPublicPath("/auth/end-session")).toBe(true);
    expect(isPublicPath("/today")).toBe(false);
    expect(isPublicPath("/settings")).toBe(false);
    expect(isPublicPath("/sign-in-elsewhere")).toBe(false);
  });
});

describe("sign-in page messages", () => {
  it("shows the domain refusal in the user's words", () => {
    expect(DOMAIN_REFUSED_MESSAGE).toBe("Only properlypr.com Google Workspace accounts can sign in.");
    expect(signInErrorMessage("domain")).toBe(DOMAIN_REFUSED_MESSAGE);
  });

  it("explains a disabled account and falls back to a generic message", () => {
    expect(signInErrorMessage("disabled")).toBe(
      "Your account has been disabled. Ask an admin if you need access again.",
    );
    expect(signInErrorMessage("AccessDenied")).toMatch(/Try again/);
    expect(signInErrorMessage(undefined)).toBeNull();
    expect(signInErrorMessage(["domain", "x"])).toBe(DOMAIN_REFUSED_MESSAGE);
  });
});
