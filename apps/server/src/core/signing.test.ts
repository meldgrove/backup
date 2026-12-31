import { generateKeyPair, SignJWT } from "jose";
import { expect, it } from "vitest";
import { acceptedAlgorithm, SIGNING_ALGORITHMS } from "./signing";

it("accepts the listed public-key algorithms and nothing else", async () => {
  expect(SIGNING_ALGORITHMS).toEqual(["RS256", "PS256", "ES256", "EdDSA"]);
  for (const alg of SIGNING_ALGORITHMS) {
    const { privateKey } = await generateKeyPair(alg);
    expect(acceptedAlgorithm(await new SignJWT({}).setProtectedHeader({ alg }).sign(privateKey))).toBe(true);
  }
  const shared = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).sign(Buffer.alloc(32, 1));
  expect(acceptedAlgorithm(shared)).toBe(false);
  const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.e30.`;
  expect(acceptedAlgorithm(unsigned)).toBe(false);
  expect(acceptedAlgorithm("not a token")).toBe(false);
});
