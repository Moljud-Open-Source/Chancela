import type { Tests } from "../deps/testing.ts";
import { checkValue, parseDefinition, planProps, propsOf, type KeyDef, type Schema } from "./schema.ts";
import { api, BASIC_SCHEMA, makeApp, panel, ROOT, rootSession, scenario, signIn } from "./testkit.ts";

export default function (tests: Tests) {
  const { test, assert } = tests;
  const key = (input: Record<string, unknown>) => parseDefinition(input.key, input) as KeyDef;

  test("values are checked against the type, the allowed list and the length", () => {
    const role = key({ key: "role", type: "string", allowed: ["user", "administrator"] });
    assert.equal(checkValue(role, "user"), null);
    assert.equal(checkValue(role, "owner"), "not_allowed");
    assert.equal(checkValue(role, 1), "wrong_type");
    assert.equal(checkValue(key({ key: "nick", type: "string", maxLength: 3 }), "abcd"), "too_long");
    assert.equal(checkValue(key({ key: "age", type: "integer" }), 1.5), "wrong_type");
    assert.equal(checkValue(key({ key: "age", type: "integer" }), 42), null);
    assert.equal(checkValue(key({ key: "score", type: "number" }), 1.5), null);
    assert.equal(checkValue(key({ key: "score", type: "number" }), "1.5"), "wrong_type");
    assert.equal(checkValue(key({ key: "vip", type: "boolean" }), "true"), "wrong_type");
    assert.equal(checkValue(key({ key: "tags", type: "string[]", allowed: ["a", "b"] }), ["a", "b"]), null);
    assert.equal(checkValue(key({ key: "tags", type: "string[]", allowed: ["a", "b"] }), ["a", "c"]), "not_allowed");
    assert.equal(checkValue(key({ key: "tags", type: "string[]" }), "a"), "wrong_type");
  });

  test("a key definition is validated", () => {
    assert.equal(parseDefinition("1bad", { type: "string" }), "invalid_key_name");
    assert.equal(parseDefinition("has space", { type: "string" }), "invalid_key_name");
    assert.equal(parseDefinition("trailing.", { type: "string" }), "invalid_key_name");
    assert.equal(typeof parseDefinition("backoffice.user-type_2", { type: "string" }), "object", "dots, dashes and underscores are part of the name");
    assert.equal(parseDefinition("k", { type: "object" }), "invalid_type");
    assert.equal(parseDefinition("k", { type: "integer", allowed: ["1"] }), "invalid_allowed");
    assert.equal(parseDefinition("k", { type: "string", allowed: ["a"], default: "b" }), "invalid_default");
    assert.equal(parseDefinition("k", { type: "boolean", default: "yes" }), "invalid_default");
    assert.equal(parseDefinition("k", { type: "boolean", required: true }), "required_needs_default", "a required key always has a value, so it needs one to start with");
    assert.equal(typeof parseDefinition("k", { type: "boolean", required: true, default: false }), "object");
  });

  test("props: the defaults, with what was stored and still fits; unknown keys are refused, null removes, and the size is limited", () => {
    const schema: Schema = new Map([
      key({ key: "role", type: "string", required: true, default: "user", allowed: ["user", "administrator"] }),
      key({ key: "bio", type: "string", maxLength: 4000 }), key({ key: "tags", type: "string[]" }), key({ key: "vip", type: "boolean", default: false }),
    ].map((def) => [def.key, def]));
    assert.equal(propsOf(schema, {}), { role: "user", vip: false }, "nothing written: every default");
    assert.equal(propsOf(schema, { role: "administrator", bio: "x", vip: true, gone: 1 }), { role: "administrator", bio: "x", vip: true }, "a key no longer in the schema does not exist");
    assert.equal(propsOf(schema, { role: "owner", vip: "yes" }), { role: "user", vip: false }, "a value that no longer fits falls back to the default");

    const current = propsOf(schema, { bio: "x" });
    assert.equal(planProps(schema, current, { other: 1 }), { ok: false, code: "unknown_prop", key: "other" });
    assert.equal(planProps(schema, current, { role: null }), { ok: false, code: "required_prop", key: "role" });
    assert.equal(planProps(schema, current, { bio: null, role: "user" }), { ok: true, next: { role: "user", vip: false }, changes: { bio: { from: "x", to: null } } });
    assert.equal(planProps(schema, current, { vip: true }).ok && (planProps(schema, current, { vip: true }) as { changes: unknown }).changes, { vip: { from: false, to: true } });
    const big = Array.from({ length: 20 }, (_, index) => `${index}`.padEnd(3999, "x"));
    assert.equal(planProps(schema, current, { tags: big }), { ok: false, code: "props_too_large" });
  });

  scenario(tests, "an administrator creates, edits, deactivates and deletes users, with each app's props apart", async (app, google) => {
    const root = await rootSession(app, google);
    const backoffice = await makeApp(app, root, "backoffice", BASIC_SCHEMA);
    const billing = await makeApp(app, root, "billing", { type: "object", properties: { tier: { type: "string", enum: ["free", "pro"] } } });
    const shown = async (email: string) => {
      const found = await panel(app, root, "GET", `/api/admin/users/${email}`);
      return { ...found.body, apps: Object.fromEntries(found.body.apps.map((item: any) => [item.name, item.props])) };
    };

    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: "not-an-email" })).status, 422);
    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [backoffice.id]: { role: "owner" } } })).body, { error: "invalid_value", app: "backoffice", key: "role", problem: "not_allowed" });
    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [backoffice.id]: { tier: "pro" } } })).body.error, "unknown_prop", "billing's key is not backoffice's");
    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { app_nope: { tier: "pro" } } })).body.error, "app_not_found");
    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: " Ana@Example.org ", props: { [billing.id]: { tier: "pro" } } })).status, 201);
    assert.equal((await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" })).body.error, "user_exists");

    let ana = await shown("ana@example.org");
    assert.equal([ana.email, ana.isAdmin, ana.active, ana.root], ["ana@example.org", false, true, null]);
    assert.equal(ana.apps, { backoffice: { role: "user" }, billing: { tier: "pro" } }, "each app's props, with the defaults where nothing was written");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org")).body.props, { role: "user" }, "the app sees only its own");

    assert.equal((await panel(app, root, "PATCH", "/api/admin/users/ana@example.org", { props: { [backoffice.id]: { role: "administrator", usertype: "clerk" }, [billing.id]: { tier: null } } })).status, 200);
    assert.equal((await panel(app, root, "PATCH", "/api/admin/users/ana@example.org", { props: { [backoffice.id]: { role: null } } })).body, { error: "required_prop", app: "backoffice", key: "role" });
    await panel(app, root, "PATCH", "/api/admin/users/ana@example.org", { active: false });
    ana = await shown("ana@example.org");
    assert.equal([ana.active, ana.apps], [false, { backoffice: { role: "administrator", usertype: "clerk" }, billing: {} }], "deactivating keeps the props");
    await panel(app, root, "PATCH", "/api/admin/users/ana@example.org", { active: true });

    const log = (await panel(app, root, "GET", "/api/admin/audit?action=user.props_changed")).body.entries;
    assert.equal(log[0].detail, { changes: { backoffice: { role: { from: "user", to: "administrator" }, usertype: { from: null, to: "clerk" } }, billing: { tier: { from: "pro", to: null } } } }, "the log says which app's props changed");

    await panel(app, root, "POST", "/api/admin/users", { email: "bob@example.org" });
    const found = (await panel(app, root, "GET", "/api/admin/users?q=BOB")).body;
    assert.equal(found.users.map((user: any) => user.email), ["bob@example.org"]);
    assert.equal((await panel(app, root, "GET", "/api/admin/users?q=%25")).body.users, [], "a search is text, not a pattern");

    assert.equal((await panel(app, root, "DELETE", "/api/admin/users/ana@example.org")).status, 200);
    assert.equal((await panel(app, root, "GET", "/api/admin/users/ana@example.org")).status, 404);
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org")).status, 404);
  });

  scenario(tests, "the root cannot be deleted, deactivated or demoted; nobody removes themself", async (app, google) => {
    const root = await rootSession(app, google);
    assert.equal((await panel(app, root, "DELETE", `/api/admin/users/${ROOT}`)).body.error, "root_protected");
    assert.equal((await panel(app, root, "PATCH", `/api/admin/users/${ROOT}`, { active: false })).body.error, "root_protected");

    await panel(app, root, "POST", "/api/admin/users", { email: "admin@example.org", isAdmin: true });
    const admin = (await signIn(app, google, "admin@example.org")).cookie;
    assert.equal((await panel(app, admin, "DELETE", `/api/admin/users/${ROOT}`)).body.error, "root_protected", "not even another administrator");
    assert.equal((await panel(app, admin, "PATCH", `/api/admin/users/${ROOT}`, { active: false })).body.error, "root_protected");
    assert.equal((await panel(app, admin, "PATCH", `/api/admin/users/${ROOT}`, { convertRoot: true })).body.error, "not_stale_root");
    assert.equal((await panel(app, admin, "PATCH", "/api/admin/users/admin@example.org", { isAdmin: false })).body.error, "cannot_change_self");
    assert.equal((await panel(app, admin, "DELETE", "/api/admin/users/admin@example.org")).body.error, "cannot_change_self");
    assert.equal((await panel(app, root, "GET", "/api/admin/users")).body.users.length, 2, "everybody is still there");

    // An administrator has the same powers as the root over users and apps.
    const made = await panel(app, admin, "POST", "/api/admin/apps", { name: "portal" });
    assert.equal(made.status, 201);
    assert.equal((await panel(app, admin, "PUT", `/api/admin/apps/${made.body.id}/schema`, BASIC_SCHEMA)).status, 200);
    assert.equal((await panel(app, admin, "POST", "/api/admin/users", { email: "other@example.org", isAdmin: true })).status, 201);
  });

  scenario(tests, "an administrator can load an app's schema from a file, which replaces it as the app would", async (app, google) => {
    const root = await rootSession(app, google);
    const portal = await makeApp(app, root, "portal", BASIC_SCHEMA);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [portal.id]: { usertype: "clerk", plan: "gold" } } });
    const path = `/api/admin/apps/${portal.id}/schema`;

    const exported = await app.fetch(path, { headers: { Cookie: root } });
    assert.equal(exported.headers.get("Content-Type"), "application/schema+json; charset=utf-8");
    assert(exported.headers.get("Content-Disposition")?.includes('filename="portal-schema.json"'));
    const file = JSON.parse(await exported.text());
    assert.equal([file.title, Object.keys(file.properties), file.required], ["portal props", ["role", "usertype", "plan"], ["role"]]);

    delete file.properties.plan;
    file.properties.usertype.enum = ["manager"];
    file.properties.team = { type: "string", default: "none" };
    const replaced = await panel(app, root, "PUT", path, file);
    assert.equal(replaced.body, { ok: true, keys: 3, created: ["team"], updated: ["usertype"], unchanged: ["role"], removed: ["plan"], dropped: 1 });
    assert.equal((await api(app, portal.credential, "GET", "/users/ana@example.org")).body.props, { role: "user", team: "none" }, "plan is gone, clerk no longer fits, team is at its default");
    assert.equal((await panel(app, root, "GET", "/api/admin/apps")).body.apps[0].schema.map((def: KeyDef) => def.key), ["role", "usertype", "team"], "in the order of the file");

    assert.equal((await panel(app, root, "PUT", path, { properties: { x: { type: "string", pattern: "a" } } })).body, { error: "unsupported_keyword", key: "x", keyword: "pattern" });
    assert.equal((await panel(app, root, "PUT", path, [])).body.error, "invalid_file");
    assert.equal((await panel(app, root, "PUT", "/api/admin/apps/app_nope/schema", file)).status, 404);
    const audit = (await panel(app, root, "GET", "/api/admin/audit?action=app.schema_replaced")).body.entries;
    assert.equal([audit[0].actorType, audit[0].actor, audit[0].target, audit[0].detail.removed], ["admin", ROOT, "portal", ["plan"]]);
  });

  scenario(tests, "an app starts with nothing granted and no schema, and its credential is shown only once", async (app, google) => {
    const root = await rootSession(app, google);
    const created = await panel(app, root, "POST", "/api/admin/apps", { name: "backoffice" });
    assert(/^chk_[A-Za-z0-9_-]{43}$/.test(created.body.credential), "a long random credential");
    assert.equal((await panel(app, root, "POST", "/api/admin/apps", { name: "backoffice" })).body.error, "app_exists");
    assert.equal((await panel(app, root, "POST", "/api/admin/apps", { name: " " })).body.error, "invalid_name");

    const listing = await panel(app, root, "GET", "/api/admin/apps");
    const [listed] = listing.body.apps;
    assert.equal(listed.powers, { list: false, create: false, deactivate: false, delete: false, write: false }, "the five powers come unticked");
    assert.equal(listed.schema, [], "no prop yet");
    assert.equal(listed.keyPrefix, created.body.credential.slice(0, 10));
    assert(!JSON.stringify(listing.body).includes(created.body.credential), "the credential is never shown again");

    await panel(app, root, "PATCH", `/api/admin/apps/${listed.id}`, { powers: { list: true, write: true } });
    await api(app, created.body.credential, "PUT", "/schema", BASIC_SCHEMA);
    const [changed] = (await panel(app, root, "GET", "/api/admin/apps")).body.apps;
    assert.equal(changed.powers, { list: true, create: false, deactivate: false, delete: false, write: true });
    assert.equal(changed.schema.map((def: KeyDef) => [def.key, def.type, def.required, def.default]), [["role", "string", true, "user"], ["usertype", "string", false, null], ["plan", "string", false, null]]);

    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [listed.id]: { usertype: "clerk" } } });
    assert.equal((await panel(app, root, "DELETE", `/api/admin/apps/${listed.id}`)).status, 200);
    assert.equal((await panel(app, root, "GET", "/api/admin/apps")).body.apps, []);
    assert.equal((await panel(app, root, "GET", "/api/admin/users/ana@example.org")).body.apps, [], "the app's props went with it");
  });
}
