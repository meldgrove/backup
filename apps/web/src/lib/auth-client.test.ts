import { expect, it, vi } from "vitest";
import { authClient, finishSignOut, verifyPasskey } from "./auth-client";

vi.mock("better-auth/react", () => ({ createAuthClient: () => ({ signIn: { social: vi.fn() } }) }));

it("posts the hint and fixed return URI to IAM without putting the token in the URL", () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => undefined);
  try {
    const url = "https://login.example.org/end";
    const hint = "test-hint";
    const returnTo = window.location.origin + "/sign-in";
    finishSignOut({ url, id_token_hint: hint, post_logout_redirect_uri: returnTo });
    expect(submit).toHaveBeenCalledOnce();
    const form = document.querySelector("form")!;
    expect(form.action).toBe(url);
    expect(form.method).toBe("post");
    expect(Object.fromEntries(new FormData(form))).toEqual({
      id_token_hint: hint,
      post_logout_redirect_uri: returnTo,
    });
    form.remove();
  } finally {
    submit.mockRestore();
  }
});

it("requests active authentication on a sensitive write and returns to the current page", async () => {
  await verifyPasskey();
  expect(authClient.signIn.social).toHaveBeenCalledWith({
    provider: "oidc",
    callbackURL: window.location.pathname + window.location.search + window.location.hash,
    errorCallbackURL: "/sign-in",
    additionalParams: { prompt: "login", max_age: "0" },
  });
});
