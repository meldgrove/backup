import { expect, it } from "vitest";
import { envelope, FORMATS } from "./envelope";
import { renewSecrets } from "./rotate-secrets";

it("saves kept secrets with the current key, and leaves everything else alone", () => {
  const [old, next] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
  const secrets = envelope(FORMATS, "v1");
  const cipher = {
    isSealed: secrets.isSealed,
    renew: (stored: string) => secrets.renew([next, old], stored),
  };
  const lost = secrets.encrypt([Buffer.alloc(32, 3)], "lost");
  const other = { host: "smtp.example.org", user: "v1:relay", port: 587, none: null, list: ["a", lost] };
  const { password, ...rest } = renewSecrets(
    { ...other, password: secrets.encrypt([old], "secret") },
    cipher,
  );
  expect(rest).toEqual(other);
  expect(secrets.decrypt([next], password)).toBe("secret");
});
