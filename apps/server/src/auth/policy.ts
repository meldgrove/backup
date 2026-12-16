import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { config } from "../config";
import type { DbOrTx } from "../db/client";
import { staffRevisions, type StaffPolicy } from "../db/schema";

export function directoryFingerprint() {
  const { OIDC_GROUPS_CLAIM, adminGroups, superadminGroups } = config();
  return adminGroups.length || superadminGroups.length
    ? createHash("sha256")
        .update(
          JSON.stringify([
            OIDC_GROUPS_CLAIM,
            adminGroups,
            ...(superadminGroups.length ? [superadminGroups] : []),
          ]),
        )
        .digest("hex")
    : null;
}

export function configured(policy: StaffPolicy) {
  const settings = config();
  if (
    settings.NODE_ENV === "production" &&
    (!settings.OIDC_ISSUER.startsWith("https://") || !settings.APP_URL.startsWith("https://"))
  )
    return false;
  return (
    (policy.mode === "native") === settings.IAM_NATIVE &&
    policy.pilot ===
      (settings.IAM_ZITADEL_TOKEN && !settings.IAM_BUNDLED ? settings.IAM_ORIGIN : undefined) &&
    (settings.IAM_BUNDLED
      ? policy.bundled?.origin === settings.IAM_ORIGIN && policy.bundled?.appOrigin === settings.APP_URL
      : policy.bundled === undefined) &&
    settings.OIDC_ISSUER === policy.issuer &&
    settings.OIDC_CLIENT_ID === policy.clientId &&
    settings.OIDC_SCOPES.split(/\s+/).includes("openid") &&
    ((policy.mode === "native" && policy.maxAgeSeconds >= 60 && policy.maxAgeSeconds <= 900) ||
      policy.mode === "local" ||
      (policy.mode === "groups" &&
        !!policy.source &&
        policy.directory !== null &&
        directoryFingerprint() === policy.directory))
  );
}

export async function currentPolicy(db: DbOrTx) {
  const [active] = await db
    .select({ id: staffRevisions.id, policy: staffRevisions.policy })
    .from(staffRevisions)
    .where(eq(staffRevisions.active, true));
  return active && configured(active.policy) ? active : null;
}
