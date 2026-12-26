import type { Database } from "../deps/databases.ts";
import type { Tests } from "../deps/testing.ts";
import { readConfig } from "./config.ts";
import { viewerOf } from "./sessions.ts";
import { makeApp, panel, ROOT, rootSession, scenario, SECRETS, signIn } from "./testkit.ts";
import { rootState } from "./users.ts";

export default function (tests: Tests) {
  const { test, assert } = tests;

  test("without the settings, the login page says which are missing and never shows a value", { secrets: { CHANCELA_INTERNAL_AUTH_TYPE: "password", CHANCELA_GOOGLE_CLIENT_ID: "the-client-id-value" } }, async (app) => {
    const page = await (await app.fetch("/login")).text();
    for (const name of ["CHANCELA_INTERNAL_AUTH_TYPE", "CHANCELA_GOOGLE_CLIENT_SECRET", "CHANCELA_FIRST_ROOT_EMAIL"]) assert(page.includes(name), name);
    assert(!page.includes("CHANCELA_GOOGLE_CLIENT_ID"), "a setting that is fine is not listed");
    assert(!page.includes("the-client-id-value") && !page.includes("password"), "no value appears");
    assert(!page.includes("/auth/google/start"), "there is no sign-in button");
    assert.equal((await app.fetch("/auth/google/start")).headers.get("Location"), "/login?error=config");
  });

  test("the unconfigured login page shows how to finish the setup, with the redirect URI the sign-in really sends", { secrets: { ...SECRETS, CHANCELA_INTERNAL_AUTH_TYPE: "github", CHANCELA_FIRST_ROOT_EMAIL: "one@example.org, two@example.org" } }, async (app) => {
    const page = await (await app.fetch("/login", { headers: { "Accept-Language": "en" } })).text();
    const callback = /<code class="copy">([^<]+)<\/code>/.exec(page)?.[1] ?? "";
    assert(/^https?:\/\/[^/]+\/auth\/google\/callback$/.test(callback), `the redirect URI is shown whole: ${callback}`);
    assert(page.includes("<code>openid email profile</code>"), "the scopes are shown");
    assert(page.includes("Web application") && page.includes("leave blank"), "the client type and the JavaScript origins are explained");
    assert(page.includes("the only one accepted is google"), "an invalid type says what is expected");
    assert(page.includes("expected a single e-mail"), "an invalid root e-mail says what is expected");
    assert(page.includes("press Deploy"), "it says what to do after saving");
    for (const value of ["github", "one@example.org", "two@example.org", "test-client-id", "test-client-secret"]) assert(!page.includes(value), `no value appears: ${value}`);
    assert(!page.includes("CHANCELA_GOOGLE_CLIENT_ID") && !page.includes("CHANCELA_GOOGLE_CLIENT_SECRET"), "settings that are fine are not listed");
    for (const language of ["pt", "es"]) {
      const translated = await (await app.fetch("/login", { headers: { "Accept-Language": language } })).text();
      assert(translated.includes(`<code class="copy">${callback}</code>`) && translated.includes("web.client_id") === false, language);
    }
  });

  scenario(tests, "once configured, the setup instructions are gone and the sign-in sends the redirect URI the page showed", async (app) => {
    const page = await (await app.fetch("/login")).text();
    assert(!page.includes("/auth/google/callback") && !page.includes("CHANCELA_") && !page.includes("openid"), "nothing of the setup is left");
    const sent = new URL((await app.fetch("/auth/google/start")).headers.get("Location")!).searchParams;
    assert.equal(sent.get("redirect_uri"), `${new URL(sent.get("redirect_uri")!).origin}/auth/google/callback`);
    assert.equal(sent.get("scope"), "openid email profile");
  });

  test("the settings are read with clear problems", () => {
    const secrets = (values: Record<string, string>) => ({ get: (name: string) => { if (!(name in values)) throw new Error("not set"); return values[name]; } });
    assert.equal(readConfig(secrets(SECRETS)), { ok: true, clientId: "test-client-id", clientSecret: "test-client-secret", rootEmail: ROOT });
    assert.equal(readConfig(secrets({ ...SECRETS, CHANCELA_FIRST_ROOT_EMAIL: " Root@Example.ORG " })).ok, true, "the root e-mail is trimmed and lowercased");
    assert.equal(readConfig(secrets({ ...SECRETS, CHANCELA_INTERNAL_AUTH_TYPE: "github", CHANCELA_FIRST_ROOT_EMAIL: "not-an-email" })), {
      ok: false, problems: [{ name: "CHANCELA_INTERNAL_AUTH_TYPE", problem: "invalid" }, { name: "CHANCELA_FIRST_ROOT_EMAIL", problem: "invalid" }],
    });
  });

  scenario(tests, "the sign-in sends the person to Google with state, nonce and PKCE", async (app) => {
    const start = await app.fetch("/auth/google/start");
    assert.equal(start.status, 302);
    const url = new URL(start.headers.get("Location")!);
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    for (const name of ["state", "nonce", "code_challenge"]) assert((url.searchParams.get(name) ?? "").length >= 43, name);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("client_id"), "test-client-id");
    assert(url.searchParams.get("redirect_uri")!.endsWith("/auth/google/callback"));
    const cookie = start.headers.getSetCookie()[0];
    assert(cookie.startsWith("__Host-chancela_oauth=") && cookie.includes("HttpOnly") && cookie.includes("Secure") && cookie.includes("SameSite=Lax"));
  });

  scenario(tests, "the root signs in without being registered and reaches the panel", async (app, google) => {
    assert.equal((await app.fetch("/admin/")).headers.get("Location"), "/login", "signed out: sent to the login");
    const { cookie, location } = await signIn(app, google, ROOT);
    assert(cookie, "a session was created");
    assert.equal(location, "/");
    assert.equal((await app.fetch("/", { headers: { Cookie: cookie! } })).headers.get("Location"), "/admin/");
    const page = await app.fetch("/admin/", { headers: { Cookie: cookie! } });
    assert.equal(page.status, 200);
    assert((page.headers.get("Content-Security-Policy") ?? "").includes("script-src 'self'"), "pages carry the content security policy");
    assert((page.headers.get("Content-Security-Policy") ?? "").includes("font-src 'self'"), "pages may load the label's own fonts");

    const sent = new URLSearchParams(await google.calls[0].text());
    assert.equal(sent.get("grant_type"), "authorization_code");
    assert((sent.get("code_verifier") ?? "").length >= 43, "the PKCE verifier goes to Google");

    const { body } = await panel(app, cookie, "GET", "/api/admin/users");
    assert.equal(body.users.map((user: any) => [user.email, user.root, user.isAdmin]), [[ROOT, "current", false]], "the root's power is not an admin flag in the database");
  });

  scenario(tests, "the session cookie is protected and the database keeps no token", async (app, google) => {
    const { cookie } = await signIn(app, google, ROOT);
    assert(cookie!.startsWith("__Host-chancela_session="));
    const { body } = await panel(app, cookie, "GET", "/api/admin/audit");
    assert(!JSON.stringify(body).includes(cookie!.split("=")[1]), "the token is not in the audit log");
  });

  scenario(tests, "an e-mail outside the directory has no access, and the attempt is audited", async (app, google) => {
    const stranger = await signIn(app, google, "stranger@example.org");
    assert.equal(stranger.cookie, null);
    assert.equal(stranger.location, "/login?error=no_access");
    assert.equal((await app.fetch("/login?error=no_access")).status, 403);

    const root = await rootSession(app, google);
    const { body } = await panel(app, root, "GET", "/api/admin/audit?action=login.refused");
    assert.equal(body.entries.map((entry: any) => [entry.actor, entry.detail.reason]), [["stranger@example.org", "no_access"]]);
  });

  scenario(tests, "an unverified e-mail is refused, even the root's", async (app, google) => {
    const attempt = await signIn(app, google, ROOT, { email_verified: false });
    assert.equal(attempt.cookie, null);
    assert.equal(attempt.location, "/login?error=unverified");
  });

  scenario(tests, "a wrong state, nonce, audience, issuer or an expired token is refused", async (app, google) => {
    assert.equal((await signIn(app, google, ROOT, { state: "forged" })).location, "/login?error=state");
    assert.equal((await app.fetch("/auth/google/callback?code=x&state=y")).headers.get("Location"), "/login?error=state", "no cookie from the first step");
    for (const claims of [{ nonce: "another" }, { aud: "another-client" }, { iss: "https://evil.example" }, { exp: 1 }, { sub: "" }]) {
      const attempt = await signIn(app, google, ROOT, claims);
      assert.equal([attempt.cookie, attempt.location], [null, "/login?error=google"], JSON.stringify(claims));
    }
    google.fail = true;
    assert.equal((await signIn(app, google, ROOT)).location, "/login?error=google", "Google refusing the code");
  });

  scenario(tests, "a registered user signs in and sees only their own profile, read only", async (app, google) => {
    const root = await rootSession(app, google);
    const portal = await makeApp(app, root, "portal", { type: "object", required: ["role"], properties: {
      role: { type: "string", default: "user", "x-chancela-selfVisible": true }, "internal.note": { type: "string" },
    } });
    const created = await panel(app, root, "POST", "/api/admin/users", { email: "Ana@Example.org", props: { [portal.id]: { "internal.note": "hidden from her" } } });
    assert.equal(created.status, 201);

    const ana = await signIn(app, google, "ana@example.org");
    assert(ana.cookie);
    assert.equal((await app.fetch("/", { headers: { Cookie: ana.cookie! } })).headers.get("Location"), "/me");
    assert.equal((await app.fetch("/admin/", { headers: { Cookie: ana.cookie! } })).headers.get("Location"), "/me");
    const page = await (await app.fetch("/me", { headers: { Cookie: ana.cookie! } })).text();
    assert(page.includes("ana@example.org") && page.includes("portal") && page.includes("role"), "her e-mail, the app and the visible prop");
    assert(!page.includes("internal.note") && !page.includes("hidden from her"), "a prop not marked as visible is not shown");
    assert(!page.includes("<form") && !page.includes("<input"), "nothing to edit");

    assert.equal((await panel(app, ana.cookie, "GET", "/api/admin/users")).status, 403, "a common user cannot use the panel's routes");
    assert.equal((await panel(app, ana.cookie, "POST", "/api/admin/users", { email: "x@example.org" })).status, 403);
  });

  scenario(tests, "deactivating or demoting takes effect on the very next request", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "bia@example.org", isAdmin: true });
    const bia = await signIn(app, google, "bia@example.org");
    assert.equal((await panel(app, bia.cookie, "GET", "/api/admin/users")).status, 200);

    await panel(app, root, "PATCH", "/api/admin/users/bia@example.org", { isAdmin: false });
    assert.equal((await panel(app, bia.cookie, "GET", "/api/admin/users")).status, 403, "demoted");
    await panel(app, root, "PATCH", "/api/admin/users/bia@example.org", { active: false });
    assert.equal((await panel(app, bia.cookie, "GET", "/api/admin/users")).status, 401, "deactivated");
    assert.equal((await signIn(app, google, "bia@example.org")).location, "/login?error=no_access", "and cannot sign in again");
  });

  scenario(tests, "the same e-mail from another Google account is refused until an administrator releases it", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "caio@example.org" });
    assert((await signIn(app, google, "caio@example.org", { sub: "first-account" })).cookie);
    assert.equal((await signIn(app, google, "caio@example.org", { sub: "second-account" })).location, "/login?error=account_mismatch");
    await panel(app, root, "PATCH", "/api/admin/users/caio@example.org", { unlinkGoogle: true });
    assert((await signIn(app, google, "caio@example.org", { sub: "second-account" })).cookie, "released");
  });

  scenario(tests, "changes need the panel's own header and origin; signing out ends the session", async (app, google) => {
    const root = await rootSession(app, google);
    const forged = await app.fetch("/api/admin/users", { method: "POST", headers: { Cookie: root }, body: JSON.stringify({ email: "x@example.org" }) });
    assert.equal(forged.status, 403, "without the header");
    const foreign = await app.fetch("/api/admin/users", {
      method: "POST", headers: { Cookie: root, "X-Chancela-Request": "1", Origin: "https://evil.example" }, body: JSON.stringify({ email: "x@example.org" }),
    });
    assert.equal(foreign.status, 403, "from another site");
    assert.equal((await app.fetch("/auth/logout", { method: "POST", headers: { Cookie: root } })).status, 403);

    assert.equal((await panel(app, root, "POST", "/auth/logout")).status, 204);
    assert.equal((await panel(app, root, "GET", "/api/admin/users")).status, 401, "the old cookie no longer works");
  });

  scenario(tests, "with a public address set, Google, the panel and the apps all receive it, not the address the server sees", async (app, google) => {
    const sent = new URL((await app.fetch("/auth/google/start")).headers.get("Location")!).searchParams;
    assert.equal(sent.get("redirect_uri"), "https://id.example.org/auth/google/callback");
    const root = await rootSession(app, google);
    assert.equal(new URLSearchParams(await google.calls[0].text()).get("redirect_uri"), "https://id.example.org/auth/google/callback", "the same one when trading the code");

    const change = (origin: string) => app.fetch("/api/admin/users", {
      method: "POST", headers: { Cookie: root, "X-Chancela-Request": "1", "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ email: `${new URL(origin).hostname}@example.org` }),
    });
    assert.equal((await change("https://id.example.org")).status, 201, "a change from the public address is our own");
    assert.equal((await change("https://evil.example")).status, 403, "another site is still refused");
    assert.equal((await panel(app, root, "GET", "/api/admin/apps")).body.sso, { origin: "https://id.example.org" });
  }, { ...SECRETS, CHANCELA_PUBLIC_ORIGIN: "https://id.example.org/" });

  test("a public address that is not just a site stops the sign-in and is reported by name, without its value", { secrets: { ...SECRETS, CHANCELA_PUBLIC_ORIGIN: "http://id.example.org/some/page" } }, async (app) => {
    const page = await (await app.fetch("/login", { headers: { "Accept-Language": "en" } })).text();
    assert(page.includes("CHANCELA_PUBLIC_ORIGIN") && page.includes("expected only the address of the site"), "the setting and what is expected");
    assert(!page.includes("id.example.org/some/page"), "no value appears");
    assert.equal((await app.fetch("/auth/google/start")).headers.get("Location"), "/login?error=config");
  });

  scenario(tests, "the daily cleanup removes expired sessions and keeps the valid ones", async (app, google) => {
    const root = await rootSession(app, google);
    await app.runCron("2020-01-01T03:00:00Z");
    assert.equal((await panel(app, root, "GET", "/api/admin/users")).status, 200, "a valid session survives");
    await app.runCron("2099-01-01T03:00:00Z");
    assert.equal((await panel(app, root, "GET", "/api/admin/users")).status, 401, "an expired one is deleted");
  });

  // The variable cannot change in the middle of a test, so the "old root"
  // rules are checked on the functions that decide them.
  test("a former root, no longer named by the variable, has no power and no session", async () => {
    const row = { email: "old@example.org", is_admin: 0, active: 1, authorized_by_environment: 1 };
    assert.equal(rootState(row, "old@example.org"), "current");
    assert.equal(rootState(row, "new@example.org"), "stale");
    assert.equal(rootState({ ...row, authorized_by_environment: 0 }, "new@example.org"), null);

    const db = { query: async () => [row] } as unknown as Database;
    const request = new Request("https://chancela.test/", { headers: { Cookie: "__Host-chancela_session=token" } });
    assert.equal(await viewerOf(db, request, "old@example.org"), { email: "old@example.org", role: "root", photoAt: null });
    assert.equal(await viewerOf(db, request, "new@example.org"), null, "the variable changed: the old root is signed out");
    assert.equal(await viewerOf(db, request, null), null, "and so is everyone flagged, if the variable is removed");
  });
}
