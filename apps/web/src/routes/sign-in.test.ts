import { describe, expect, it } from "vitest";
import { signInIssue } from "./sign-in";

describe("sign-in errors", () => {
  it.each([
    ["login_required", null],
    ["interaction_required", null],
    ["consent_required", null],
    ["access_denied", "noAccess"],
    ["state_not_found", "expired"],
    ["state_mismatch", "expired"],
    ["temporarily_unavailable", "unavailable"],
    ["oauth_provider_not_found", "unavailable"],
    ["unexpected provider details", "failed"],
    ["logout", "logout"],
  ])("recognizes %s without echoing provider text", (error, message) => {
    expect(signInIssue(error)).toBe(message);
  });
});
