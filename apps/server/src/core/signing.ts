import { decodeProtectedHeader } from "jose";

/**
 * How IAM may sign its tokens. The apps accept a new algorithm here first;
 * only then may IAM sign with it. Public-key algorithms only: with a shared
 * secret, every app could sign for the others.
 */
export const SIGNING_ALGORITHMS = ["RS256", "PS256", "ES256", "EdDSA"];

/** Whether a token names an accepted algorithm. It does not check the signature. */
export function acceptedAlgorithm(token: string): boolean {
  try {
    return SIGNING_ALGORITHMS.includes(decodeProtectedHeader(token).alg ?? "");
  } catch {
    return false;
  }
}
