import { storedSecrets } from "../core/crypto";
import { describeRotation, rotateSecrets, type SecretColumn } from "../core/rotate-secrets";
import { getPool } from "../db/client";
import { UsageError, type CliIo } from "./io";

/** Every column with values of `encryptSecret`. */
const SECRETS: SecretColumn[] = [
  {
    table: "settings",
    column: "value",
    fields: ["heartbeatUrl", "password", "pendingPassword", "secretAccessKey"],
    plainUrl: "heartbeatUrl",
  },
  { table: "sources", column: "secrets" },
  { table: "sessions", column: "native_logout_hint", expires: true },
];

/** `cli rotate-secrets`: encrypts stored credentials again with the first key in ENCRYPTION_KEY. */
export async function rotateSecretsCommand(args: string[], io: CliIo): Promise<number> {
  if (args.length > 0) throw new UsageError("rotate-secrets takes no arguments.");
  const { lines, done } = describeRotation(await rotateSecrets(getPool(), SECRETS, storedSecrets));
  (done ? io.out : io.err)(`${lines.join("\n")}\n`);
  return done ? 0 : 1;
}
