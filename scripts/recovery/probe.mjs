// Runs only on the internal drill networks. The fixture signs real OIDC responses
// for synthetic staff. No production provider, session or application key.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:https";
import { once } from "node:events";
import { readFileSync } from "node:fs";

const [app, phase] = process.argv.slice(2);
const hub = app === "hub";
const crm = app === "crm";
const fresh = phase === "seed" || phase === "invite";
const host = app + (fresh ? "" : "-new") + ":3000";
const base = "https://" + host;
const issuer = "https://probe:8080";
const previous = JSON.parse(readFileSync(0, "utf8"));
const random = () => randomBytes(32).toString("base64url");
const hash = (data) => createHash("sha256").update(data).digest("hex");
const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "local", alg: "RS256", use: "sig" };
const codes = new Map();
const profiles = new Map();

function check(condition, message) {
  if (!condition) throw Error(message);
}

const tls = { key: readFileSync("/tmp/issuer.key"), cert: readFileSync("/ca/issuer.pem") };
const identity = createServer(tls, async (req, res) => {
  function json(data, status = 200) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }
  if (req.url === "/.well-known/openid-configuration")
    return json({
      issuer,
      jwks_uri: issuer + "/keys",
      userinfo_endpoint: issuer + "/userinfo",
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      id_token_signing_alg_values_supported: ["RS256"],
    });
  if (req.url === "/keys") return json({ keys: [jwk] });
  if (req.url === "/userinfo") {
    const profile = profiles.get(req.headers.authorization);
    return profile ? json(profile) : json({}, 401);
  }
  if (req.url !== "/token") return json({}, 404);
  let body = "";
  for await (const chunk of req) body += chunk;
  const form = new URLSearchParams(body);
  const secret = process.env.OIDC_CLIENT_SECRET;
  const basic = "Basic " + Buffer.from("recovery:" + secret).toString("base64");
  if (
    !secret ||
    (req.headers.authorization !== basic &&
      (form.get("client_id") !== "recovery" || form.get("client_secret") !== secret))
  )
    return json({}, 401);
  const grant = codes.get(form.get("code"));
  codes.delete(form.get("code"));
  const challenge = createHash("sha256")
    .update(form.get("code_verifier") ?? "")
    .digest("base64url");
  if (!grant || challenge !== grant.challenge || form.get("redirect_uri") !== grant.callback)
    return json({}, 400);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: issuer,
    aud: "recovery",
    iat: now,
    exp: now + 300,
    nonce: grant.nonce,
    ...grant.profile,
  };
  const input = encode({ alg: "RS256", kid: jwk.kid, typ: "JWT" }) + "." + encode(payload);
  const id_token = input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  const access_token = random();
  profiles.set("Bearer " + access_token, grant.profile);
  json({ id_token, access_token, token_type: "Bearer", expires_in: 300 });
});

function browser(initial = "") {
  let cookie = initial;
  async function send(path, method = "GET", body, expected = 200) {
    const headers = { origin: base, cookie };
    if (body && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    // Talk to the web process on the private network as its reverse proxy
    // would, preserving the public origin used for redirects and cookies.
    const url = new URL(path, base);
    check(url.origin === base, "Unexpected application origin");
    headers["x-forwarded-proto"] = url.protocol.slice(0, -1);
    url.protocol = "http:";
    const result = await fetch(url, { method, headers, body, redirect: "manual" });
    check(result.status === expected, method + " " + path.split("?")[0] + " returned " + result.status);
    const cookies = result.headers.getSetCookie().map((c) => c.split(";")[0]);
    if (cookies.length) cookie = cookies.join("; ");
    return result;
  }
  const api = async (...args) => (await send(...args)).json();
  return { send, api, session: () => cookie };
}

async function signIn(name, { subject = name, deny = false } = {}) {
  const b = browser();
  const start = await b.api("/api/auth/sign-in/social", "POST", {
    provider: "oidc",
    callbackURL: "/",
    disableRedirect: true,
  });
  const auth = new URL(start.url);
  const params = auth.searchParams;
  const callback = base + "/api/auth/callback/oidc";
  check(
    auth.origin === issuer &&
      params.get("redirect_uri") === callback &&
      params.get("code_challenge_method") === "S256",
    "Unexpected OIDC request",
  );
  const code = random();
  const profile = {
    sub: subject,
    name,
    email: name + "@example.org",
    email_verified: true,
    ...(hub && { groups: name === "alex" ? ["/hub-admins", "/teams/Editors"] : ["/hub"] }),
  };
  codes.set(code, {
    profile,
    callback,
    challenge: params.get("code_challenge"),
    nonce: params.get("nonce") ?? undefined,
  });
  const response = await b.send(
    callback + "?" + new URLSearchParams({ code, state: params.get("state") }),
    "GET",
    undefined,
    302,
  );
  check(!codes.has(code), "Missing OIDC token exchange");
  if (deny) {
    if (crm)
      check(response.headers.get("location") === base + "/login?error=access_denied", "Expected OIDC denial");
    await b.send("/api/v1/me", "GET", undefined, 401);
    return;
  }
  const me = await b.api("/api/v1/me");
  const user = crm ? me.user : me;
  check(user.email === profile.email, "Wrong account");
  if (crm) check(me.security.oidc === "local", "Lost local role policy");
  return { ...b, user, teams: me.teams };
}

async function exercise() {
  // An old cookie exercises the original signing key. Then perform fresh sign-ins.
  if (phase === "signature") {
    const me = await browser(previous.cookie).api("/api/v1/me");
    check((crm ? me.user : me).id === previous.owner, "Restored session changed accounts");
    return { verified: true };
  }
  if (crm) {
    const auth = await browser().api("/api/v1/auth-config");
    check(!auth.passwordLogin && auth.sso.enabled, "Expected OIDC-only sign-in");
    await browser().send("/api/auth/sign-in/email", "POST", {}, 403);
  }
  if (previous.cookie) await browser(previous.cookie).send("/api/v1/me", "GET", undefined, 401);
  const owner = await signIn("alex");
  if (phase === "invite") {
    const team = await owner.api("/api/v1/teams", "POST", { name: "Reviewers" });
    const { user } = await owner.api("/api/v1/users", "POST", {
      name: "Kim",
      email: "kim@example.org",
      role: "viewer",
      teams: [{ id: team.id, lead: true }],
    });
    await signIn("kim", { deny: true });
    return { owner: owner.user.id, outsider: user.id, team: team.id, cookie: owner.session() };
  }
  // A verified email does not entitle an unfamiliar subject to this account.
  await signIn("alex", { subject: "unmapped", deny: true });
  if (app === "backup") {
    await signIn("kim", { deny: true });
    check(owner.user.isAdmin && (fresh || owner.user.id === previous.owner), "Lost Backup administrator");
    const sources = await owner.api("/api/v1/sources");
    check(
      sources.items
        .map((s) => s.name)
        .sort()
        .join(",") === "crm,hub",
      "Wrong catalogue sources",
    );
    return { owner: owner.user.id, cookie: owner.session() };
  }
  // An old denial must survive a new token containing the member group.
  if (hub) await signIn("pat", { deny: true });
  const outsider = await signIn("kim");
  check(owner.user.role === "admin" && outsider.user.role === (hub ? "member" : "viewer"), "Wrong roles");
  const [team] = hub ? owner.teams : outsider.teams;
  check(
    team?.name === (hub ? "Editors" : "Reviewers") && (hub || team.role === "lead"),
    "Wrong team assignment",
  );
  if (previous.team) check(previous.team === team.id, "Team changed");
  if (previous.owner)
    check(
      previous.owner === owner.user.id && previous.outsider === outsider.user.id,
      "Identity or ownership changed",
    );
  const proof = fresh
    ? {
        cookie: owner.session(),
        owner: owner.user.id,
        outsider: outsider.user.id,
        credential: random(),
        team: team.id,
      }
    : previous;
  if (hub) {
    const space = "/api/v1/handbook/spaces/proof";
    if (fresh) {
      await owner.api("/api/v1/modules/handbook", "PUT", { enabled: true });
      await owner.api("/api/v1/ai", "PUT", {
        kind: "openai_compatible",
        baseUrl: issuer + "/disabled",
        model: "offline",
        apiKey: proof.credential,
      });
      await owner.api(
        "/api/v1/handbook/spaces",
        "POST",
        {
          slug: "proof",
          name: "Proof",
          ownerIds: [proof.owner],
          access: "teams",
          teamIds: [owner.user.teams[0].id],
        },
        201,
      );
      const bytes = randomBytes(2 * 1024 * 1024);
      proof.sha256 = hash(bytes);
      const data = new FormData();
      data.append("file", new File([bytes], "sample.pdf", { type: "application/pdf" }));
      const attachment = await owner.api(space + "/files", "POST", data, 201);
      proof.file = attachment.url;
      const page = await owner.api(
        space + "/pages",
        "POST",
        { markdown: "---\ntitle: Example\n---\n\n" + attachment.markdown + "\n" },
        201,
      );
      proof.page = "/api/v1/handbook/pages/" + page.id;
    }
    check((await owner.api(space)).myRole === "owner", "Lost space owner");
    check((await owner.api(proof.page)).title === "Example", "Missing page");
    check(
      hash(Buffer.from(await (await owner.send(proof.file)).arrayBuffer())) === proof.sha256,
      "Download changed",
    );
    await outsider.send(proof.file, "GET", undefined, 404);
    await outsider.send(proof.page, "GET", undefined, 404);
    check(
      (await owner.api("/api/v1/ai")).apiKeyHint === "…" + proof.credential.slice(-4),
      "Cannot decrypt provider key",
    );
  } else {
    const path = "/api/v1/system-email";
    if (fresh) {
      await owner.api(path, "PUT", {
        smtpUrl: "smtps://fixture:" + proof.credential + "@smtp.example.org:465",
        from: "Sample <crm@example.org>",
      });
      const rows = [{ row: 1, values: { First: "Robin", Last: "Brook", Owner: owner.user.email } }];
      const imported = await owner.api("/api/v1/imports/contact/commit", "POST", {
        mapping: { First: "firstName", Last: "lastName", Owner: "ownerId" },
        rows,
      });
      check(imported.created === 1, "Import failed");
      proof.contact = "/api/v1/contacts/" + imported.results[0].id;
    }
    const contact = await owner.api(proof.contact);
    check(
      contact.owner?.id === proof.owner && contact.name === "Robin Brook",
      "Lost private contact or owner",
    );
    await outsider.send(proof.contact, "GET", undefined, 404);
    const smtp = await owner.api(path);
    check(
      smtp.hasSmtpUrl && smtp.smtpUrlReadable && smtp.smtpUrlHint.includes("smtp.example.org"),
      "Cannot decrypt mail credentials",
    );
  }
  return proof;
}

identity.listen(8080, "0.0.0.0");
await once(identity, "listening");
try {
  const proof = await exercise();
  // docker compose exec sends this to the runner in memory, never to container logs.
  process.stdout.write(JSON.stringify(fresh ? proof : { verified: true }));
} finally {
  identity.close();
  identity.closeAllConnections();
}
