import type { App, Tests } from "../deps/testing.ts";
import type { AppRow } from "./apps.ts";
import { checkApiToken } from "./tokens.ts";
import { api, BASIC_SCHEMA, makeApp, memoryDb, panel, rootSession, scenario, signIn } from "./testkit.ts";

const resolve = (app: App, credential: string, token: unknown) => api(app, credential, "POST", "/tokens/resolve", { token });

/** The root, the basic schema, an app that reads `role` and accepts tokens, and Ana signed in. */
async function start(app: App, google: Parameters<typeof signIn>[1]) {
  const root = await rootSession(app, google);
  const board = await makeApp(app, root, "board", BASIC_SCHEMA);
  await panel(app, root, "PATCH", `/api/admin/apps/${board.id}`, { allowTokens: true });
  await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
  const { cookie } = await signIn(app, google, "ana@example.org");
  return { root, board, ana: cookie as string };
}

export default function (tests: Tests) {
  const { assert } = tests;

  scenario(tests, "a person creates a token for one app, and that app learns who holds it", async (app, google) => {
    const { board, ana } = await start(app, google);

    const offered = await panel(app, ana, "GET", "/api/me/tokens");
    assert.equal(offered.body, { apps: [{ id: board.id, name: "board" }], tokens: [] });

    const made = await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: " laptop " });
    assert.equal(made.status, 201);
    assert(/^cht_[A-Za-z0-9_-]{43}$/.test(made.body.token), "the token is shown when it is made");

    const answer = await resolve(app, board.credential, made.body.token);
    assert.equal(answer.status, 200);
    assert.equal({ ...answer.body, expires_at: 0 }, { valid: true, email: "ana@example.org", expires_at: 0, admin: false, root: false, props: { role: "user" } }, "who it is, with this app's props");
    assert.equal(answer.body.expires_at, made.body.expiresAt);

    const listed = await panel(app, ana, "GET", "/api/me/tokens");
    assert.equal(listed.body.tokens.length, 1);
    const [token] = listed.body.tokens;
    assert.equal([token.name, token.app, token.prefix, typeof token.lastUsedAt], ["laptop", "board", made.body.token.slice(0, 10), "number"]);
    assert(!JSON.stringify(listed.body).includes(made.body.token), "the token itself is never shown again");

    assert.equal((await panel(app, ana, "DELETE", `/api/me/tokens/${made.body.id}`)).status, 200);
    assert.equal((await resolve(app, board.credential, made.body.token)).body, { valid: false }, "a revoked token opens nothing");
    assert.equal((await panel(app, ana, "DELETE", `/api/me/tokens/${made.body.id}`)).status, 404);
  });

  scenario(tests, "a token works for its own app only, and never as a sign-in", async (app, google) => {
    const { root, board, ana } = await start(app, google);
    const other = await makeApp(app, root, "other", BASIC_SCHEMA);
    const closed = await panel(app, ana, "POST", "/api/me/tokens", { app: other.id, name: "x" });
    assert.equal([closed.status, closed.body.error], [404, "app_not_found"], "an app that does not accept tokens is not offered");
    await panel(app, root, "PATCH", `/api/admin/apps/${other.id}`, { allowTokens: true });

    const { token } = (await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: "x" })).body;
    assert.equal((await resolve(app, other.credential, token)).body, { valid: false }, "another app cannot use it");
    assert.equal((await api(app, board.credential, "POST", "/sessions/resolve", { token })).body.valid, false, "it is not a session");
    assert.equal((await resolve(app, "chk_wrongwrongwrongwrongwrong", token)).status, 401, "the app still needs its credential");
    for (const bad of ["", "nonsense", 7, null, `cht_${"a".repeat(43)}`]) assert.equal((await resolve(app, board.credential, bad)).body, { valid: false }, String(bad));
  });

  scenario(tests, "only the owner, from Chancela's own pages, manages their tokens", async (app, google) => {
    const { root, board, ana } = await start(app, google);
    const { id } = (await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: "x" })).body;

    assert.equal((await panel(app, null, "GET", "/api/me/tokens")).status, 401);
    assert.equal((await panel(app, root, "GET", "/api/me/tokens")).body.tokens, [], "not even the root sees someone else's");
    assert.equal((await panel(app, root, "DELETE", `/api/me/tokens/${id}`)).status, 404);
    const foreign = await app.fetch("/api/me/tokens", { method: "POST", headers: { Cookie: ana, "Content-Type": "application/json" }, body: JSON.stringify({ app: board.id, name: "x" }) });
    assert.equal(foreign.status, 403, "a call without the panel's header is refused");

    for (const [body, error] of [[{ app: board.id, name: "" }, "invalid_name"], [{ app: board.id, name: "x", days: 366 }, "invalid_days"], [{ app: board.id, name: "x", days: 1.5 }, "invalid_days"]] as const) {
      const refused = await panel(app, ana, "POST", "/api/me/tokens", body);
      assert.equal([refused.status, refused.body.error], [422, error]);
    }
    for (let index = 1; index < 10; index++) assert.equal((await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: `n${index}` })).status, 201);
    const over = await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: "eleventh" });
    assert.equal([over.status, over.body.error], [409, "too_many_tokens"]);
  });

  scenario(tests, "deactivating the person, or switching tokens off for the app, revokes them", async (app, google) => {
    const { root, board, ana } = await start(app, google);
    const first = (await panel(app, ana, "POST", "/api/me/tokens", { app: board.id, name: "x" })).body.token;
    await panel(app, root, "PATCH", "/api/admin/users/ana%40example.org", { active: false });
    assert.equal((await resolve(app, board.credential, first)).body, { valid: false });
    await panel(app, root, "PATCH", "/api/admin/users/ana%40example.org", { active: true });
    assert.equal((await resolve(app, board.credential, first)).body, { valid: false }, "it does not come back with the person");

    const again = (await signIn(app, google, "ana@example.org")).cookie as string;
    const second = (await panel(app, again, "POST", "/api/me/tokens", { app: board.id, name: "x" })).body.token;
    assert.equal((await resolve(app, board.credential, second)).body.valid, true);
    await panel(app, root, "PATCH", `/api/admin/apps/${board.id}`, { allowTokens: false });
    assert.equal((await resolve(app, board.credential, second)).body, { valid: false });
    await panel(app, root, "PATCH", `/api/admin/apps/${board.id}`, { allowTokens: true });
    assert.equal((await resolve(app, board.credential, second)).body, { valid: false }, "switching it back on does not revive them");

    const page = await (await app.fetch("/me", { headers: { Cookie: again } })).text();
    assert(page.includes('id="tokens"') && page.includes("/assets/tokens.js"), "the profile offers tokens while some app accepts them");
  });

  tests.test("an expired token opens nothing", async () => {
    const db = memoryDb();
    const now = Date.now();
    const hash = (text: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)).then((bytes) => Buffer.from(bytes).toString("hex"));
    await db.batch([
      ["INSERT INTO apps (id, name, key_hash, allow_tokens, created_at) VALUES ('app_1', 'board', 'h1', 1, ?)", now],
      ["INSERT INTO users (email, created_at, updated_at) VALUES ('ana@example.org', ?, ?)", now, now],
      ["INSERT INTO api_tokens (id, token_hash, prefix, email, app_id, name, created_at, expires_at) VALUES ('tok_old', ?, 'cht_old', 'ana@example.org', 'app_1', 'old', ?, ?)", await hash("cht_old"), now - 10, now - 1],
      ["INSERT INTO api_tokens (id, token_hash, prefix, email, app_id, name, created_at, expires_at) VALUES ('tok_new', ?, 'cht_new', 'ana@example.org', 'app_1', 'new', ?, ?)", await hash("cht_new"), now, now + 60_000],
    ]);
    const [board] = await db.query<AppRow>("SELECT * FROM apps");
    assert.equal(await checkApiToken(db, "cht_old", board, new Map(), null), null);
    assert.equal((await checkApiToken(db, "cht_new", board, new Map(), null))?.email, "ana@example.org");
    assert.equal(await checkApiToken(db, "cht_new", { ...board, allow_tokens: 0 }, new Map(), null), null);
  });
}
