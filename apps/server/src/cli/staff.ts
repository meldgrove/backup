import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { configured, directoryFingerprint } from "../auth/policy";
import { operator } from "../auth/principal";
import { config } from "../config";
import { audit } from "../core/audit";
import { getDb, type Tx } from "../db/client";
import {
  accounts,
  sessions,
  settings,
  sources,
  switcherPairs,
  staffRevisions,
  users,
  verifications,
  type StaffBinding,
  type StaffPolicy,
} from "../db/schema";
import { AppError } from "../http/errors";
import { UsageError, type CliIo } from "./io";
import { json, readJsonBody } from "./settings";

const commands = z.union([
  z.tuple([z.enum(["status", "plan"])]),
  z.tuple([z.literal("apply"), z.literal("--review"), z.string().regex(/^[a-f0-9]{64}$/)]),
  z.tuple([z.literal("rollback"), z.literal("--revision"), z.uuid()]),
]);
const issuer = z
  .url({ protocol: /^https?$/ })
  .refine(
    (value) =>
      URL.canParse(value) && !/[?#]/.test(value) && !new URL(value).username && !new URL(value).password,
  );
const subject = z.string().regex(/^[\x21-\x7e]{1,255}$/);
const base = { issuer, clientId: z.string().min(1), maxAgeSeconds: z.int().min(60).max(3600) };
const role = z.enum(["admin", "superadmin"]).optional();
const mapping = z.strictObject({
  policy: z.discriminatedUnion("mode", [
    z.strictObject({ ...base, mode: z.literal("groups"), source: z.enum(["id_token", "userinfo"]) }),
    z.strictObject({ ...base, mode: z.literal("local") }),
    z.strictObject({ ...base, mode: z.literal("native"), maxAgeSeconds: z.int().min(60).max(900) }),
  ]),
  legacyIssuer: issuer.optional(),
  admins: z.array(
    z.union([
      z.strictObject({ userId: z.uuid(), subject, role, enable: z.literal(true).optional() }),
      z.strictObject({ email: z.email().max(254).toLowerCase(), subject, role }),
    ]),
  ),
  unassigned: z.array(z.uuid()).default([]),
});

const refused = (message: string) => new AppError(409, "staff_mapping", message);

async function roster(tx: Tx) {
  return tx
    .select({
      id: users.id,
      email: users.email,
      admin: users.isAdmin,
      superadmin: users.isSuperadmin,
      source: users.adminSource,
    })
    .from(users)
    .orderBy(users.id);
}

async function review(
  tx: Tx,
  input: z.infer<typeof mapping>,
  people: Awaited<ReturnType<typeof roster>>,
  current: typeof staffRevisions.$inferSelect | undefined,
) {
  const { IAM_BUNDLED, IAM_ZITADEL_TOKEN, IAM_ORIGIN, APP_URL } = config();
  const policy: StaffPolicy = {
    ...input.policy,
    ...(IAM_BUNDLED
      ? { bundled: { origin: IAM_ORIGIN!, appOrigin: APP_URL } }
      : IAM_ZITADEL_TOKEN && { pilot: IAM_ORIGIN }),
    directory: input.policy.mode === "groups" ? directoryFingerprint() : null,
  };
  if (!configured(policy)) throw refused("Check the configured provider, client and group rules.");
  if (
    (policy.mode === "native" || current?.policy.mode === "native") &&
    (current ? current.policy.mode !== policy.mode || !configured(current.policy) : people.length > 0)
  )
    throw refused("IAM passkeys require a fresh installation and its original issuer and client.");
  if (IAM_BUNDLED && !current) {
    // The worker can create a schedule before the first staff review.
    const populated = await tx.execute(sql`select 1 where exists(select from ${staffRevisions})
      or exists(select from ${sources}) or exists(select from ${switcherPairs})
      or exists(select from ${settings} where key in ('target', 'notifications', 'maintenance'))`);
    if (populated.rowCount) throw refused("Review bundled sign-in before configuring a new installation.");
  }
  if (!current && !input.admins.length) throw refused("Assign an initial administrator.");
  const byId = new Map(people.map((person) => [person.id, person]));
  const knownEmails = new Set(people.map((person) => person.email.toLowerCase()));
  const linked = new Set(current?.links.map((link) => link.userId));
  const assigned = new Set(input.unassigned);
  if (assigned.size !== input.unassigned.length || input.unassigned.some((id) => !byId.has(id)))
    throw refused("Unknown or duplicate unassigned user.");
  const subjects = new Map<string, string | null>();
  for (const admin of input.admins) {
    if (IAM_BUNDLED && !/^\d{1,32}$/.test(admin.subject))
      throw refused("Review each numeric ZITADEL subject.");
    if (policy.mode === "native" && !admin.role)
      throw refused("Review an explicit role for each IAM administrator.");
    if (admin.role && policy.mode === "groups") throw refused("Assign group roles at the provider.");
    if (subjects.has(admin.subject)) throw refused("Duplicate subject.");
    if ("email" in admin) {
      if (knownEmails.has(admin.email)) throw refused("Duplicate email. Use the existing app user ID.");
      knownEmails.add(admin.email);
      subjects.set(admin.subject, null);
    } else {
      const person = byId.get(admin.userId);
      if (!person || assigned.has(admin.userId)) throw refused("Unknown or duplicate app user.");
      if (
        !linked.has(admin.userId) &&
        !person.admin &&
        !(admin.enable && current?.policy.issuer === policy.issuer)
      )
        throw refused("A previously unassigned user needs explicit activation outside a provider change.");
      assigned.add(admin.userId);
      subjects.set(admin.subject, admin.userId);
    }
  }
  if (people.some((person) => (person.admin || linked.has(person.id)) && !assigned.has(person.id)))
    throw refused("Assign or explicitly remove each administrator.");
  const legacy = current
    ? []
    : await tx
        .select({ userId: accounts.userId, subject: accounts.accountId })
        .from(accounts)
        .where(eq(accounts.providerId, "oidc"))
        .orderBy(accounts.id);
  if (input.legacyIssuer && !legacy.length)
    throw refused("The former issuer is only valid for a legacy upgrade.");
  const legacyIssuer = input.legacyIssuer ?? policy.issuer;
  const history = await tx
    .select({ links: staffRevisions.links })
    .from(staffRevisions)
    .where(sql`${staffRevisions.policy}->>'issuer' = ${policy.issuer}`);
  const conflict = (link: StaffBinding) =>
    subjects.has(link.subject) && subjects.get(link.subject) !== link.userId;
  if (
    (legacyIssuer === policy.issuer && legacy.some(conflict)) ||
    history.some((row) => row.links.some(conflict))
  )
    throw refused("This provider subject belongs to a different app user.");
  const hash = createHash("sha256")
    .update(JSON.stringify({ current: current?.id ?? null, input, policy, people, legacy }))
    .digest("hex");
  return { policy, legacy, legacyIssuer, hash };
}

// The app user is permanent. Only the provider-specific sign-in rows are
// replaced. Source tokens, jobs, run ownership and audit records stay intact.
async function activate(tx: Tx, policy: StaffPolicy, links: StaffBinding[], previousId?: string | null) {
  await tx.delete(sessions);
  await tx.delete(verifications);
  await tx.delete(accounts).where(eq(accounts.providerId, "oidc"));
  await tx.update(users).set({
    isAdmin: false,
    isSuperadmin: false,
    directoryExpiresAt: null,
    nativeCheckedAt: null,
    nativeRights: null,
    adminSource: null,
  });
  for (const link of links) {
    await tx.insert(accounts).values({ providerId: "oidc", accountId: link.subject, userId: link.userId });
    await tx
      .update(users)
      .set({
        isAdmin: policy.mode !== "groups",
        isSuperadmin: policy.mode !== "groups" && link.role === "superadmin",
        adminSource: policy.mode !== "groups" ? "local" : "group",
        updatedAt: new Date(),
      })
      .where(eq(users.id, link.userId));
  }
  const [revision] = await tx
    .insert(staffRevisions)
    .values({ policy, links, previousId })
    .returning({ id: staffRevisions.id });
  return revision!.id;
}

export async function staffCommand(args: string[], io: CliIo) {
  const parsed = commands.safeParse(args);
  if (!parsed.success)
    throw new UsageError("Choose staff status, plan, apply --review HASH or rollback --revision UUID.");
  const [command, , value] = parsed.data;
  const input =
    command === "apply" || command === "plan"
      ? mapping.safeParse(JSON.parse(await readJsonBody(io, "cli staff plan < staff.json")))
      : null;
  if (input && !input.success)
    throw new UsageError("Invalid staff mapping. Check the policy and each administrator.");
  const result = await getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('backups.staff'))`);
    const [current] = await tx
      .select()
      .from(staffRevisions)
      .where(eq(staffRevisions.active, true))
      .for("update");
    if (command === "apply" || command === "rollback")
      await tx.execute(sql`lock table users, accounts in exclusive mode`);
    const people = await roster(tx);
    if (command === "status")
      return {
        revision: current?.id ?? null,
        mode: current?.policy.mode ?? "locked",
        configured: current ? configured(current.policy) : false,
        people: people.map((person) => ({
          ...person,
          linked: current?.links.some((link) => link.userId === person.id) ?? false,
        })),
      };
    let revision: string;
    if (command === "rollback") {
      if (!current?.previousId || current.id !== value) throw refused("No matching policy to restore.");
      const [previous] = await tx
        .select()
        .from(staffRevisions)
        .where(eq(staffRevisions.id, current.previousId));
      if (!previous || !configured(previous.policy))
        throw refused("Restore the former provider and group settings first.");
      // Never reactivate an administrator removed during a cutover.
      const retained = new Set(current.links.map((link) => link.userId));
      const links = previous.links.filter((link) => retained.has(link.userId));
      if (
        previous.policy.mode !== "groups" &&
        links.some(
          (link) =>
            link.role === "superadmin" &&
            !(
              current.policy.issuer === previous.policy.issuer &&
              current.links.some(
                (item) =>
                  item.userId === link.userId && item.subject === link.subject && item.role === "superadmin",
              )
            ),
        )
      )
        throw refused("Rollback would restore a removed superadmin role. Review a new mapping.");
      if (!links.length) throw refused("No prior administrator is still assigned. Review a new mapping.");
      await tx.update(staffRevisions).set({ active: false }).where(eq(staffRevisions.id, current.id));
      revision = await activate(tx, previous.policy, links, previous.previousId);
    } else {
      if (!input?.success) throw new UsageError("Provide the reviewed mapping on stdin.");
      const { policy, legacy, legacyIssuer, hash } = await review(tx, input.data, people, current);
      if (command === "plan")
        return {
          review: hash,
          policy,
          legacyIssuer: input.data.legacyIssuer,
          admins: input.data.admins.map((item) => ("userId" in item ? item.userId : "new")),
          roles: input.data.admins.map((item) =>
            policy.mode === "groups" ? "provider" : (item.role ?? "admin"),
          ),
          unassigned: input.data.unassigned,
        };
      if (hash !== value) throw refused("Mapping, configuration or users changed. Review a new plan.");
      if (current)
        await tx.update(staffRevisions).set({ active: false }).where(eq(staffRevisions.id, current.id));
      if (legacy.length)
        await tx
          .insert(staffRevisions)
          .values({ policy: { ...policy, issuer: legacyIssuer }, links: legacy, active: false });
      const links: StaffBinding[] = [];
      for (const admin of input.data.admins) {
        if ("email" in admin) {
          const [user] = await tx
            .insert(users)
            .values({ email: admin.email, name: admin.email })
            .returning({ id: users.id });
          links.push({ userId: user!.id, subject: admin.subject, role: admin.role });
        } else links.push({ userId: admin.userId, subject: admin.subject, role: admin.role });
      }
      revision = await activate(tx, policy, links, current?.id);
    }
    await audit(tx, operator("cli staff " + command), {
      action: "staff." + command,
      entityType: "staff_revision",
      entityId: revision,
      summary:
        command === "rollback"
          ? "Restored the preceding staff mapping"
          : "Applied the reviewed staff mapping",
    });
    return { revision };
  });
  io.out(json(result));
  return 0;
}
