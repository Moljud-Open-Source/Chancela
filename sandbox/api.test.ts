import type { Tests } from "../deps/testing.ts";
import { api, BASIC_SCHEMA, defineSchema, makeApp, panel, ROOT, rootSession, scenario } from "./testkit.ts";

export default function (tests: Tests) {
  const { assert } = tests;

  scenario(tests, "an app defines its own schema through the API, and reads it back", async (app, google) => {
    const root = await rootSession(app, google);
    const backoffice = await makeApp(app, root, "backoffice");
    assert.equal((await api(app, backoffice.credential, "GET", "/schema")).body.properties, {}, "an app starts with no props");

    const defined = await defineSchema(app, backoffice.credential);
    assert.equal(defined.body, { ok: true, keys: 3, created: ["role", "usertype", "plan"], updated: [], unchanged: [], removed: [], dropped: 0 });
    const read = await api(app, backoffice.credential, "GET", "/schema");
    assert.equal([read.body.title, Object.keys(read.body.properties), read.body.required], ["backoffice props", ["role", "usertype", "plan"], ["role"]]);
    assert.equal(read.body.properties.role, { type: "string", enum: ["user", "administrator"], maxLength: 4000, default: "user", "x-chancela-selfVisible": true });
    assert.equal((await defineSchema(app, backoffice.credential, read.body)).body.unchanged, ["role", "usertype", "plan"], "sending the schema back changes nothing: an app can do it at every start");

    const refused = await api(app, backoffice.credential, "PUT", "/schema", { type: "object", properties: { level: { type: "integer", minimum: 1 } } });
    assert.equal([refused.status, refused.body.error], [422, { code: "invalid_schema", message: "The document is not a schema Chancela can apply.", reason: "unsupported_keyword", key: "level", keyword: "minimum" }]);
    assert.equal((await api(app, backoffice.credential, "PUT", "/schema", { type: "object", properties: { team: { type: "string" } }, required: ["team"] })).body.error.reason, "required_needs_default");
    assert.equal((await api(app, backoffice.credential, "PUT", "/schema", [])).status, 400);
    assert.equal(Object.keys((await api(app, backoffice.credential, "GET", "/schema")).body.properties), ["role", "usertype", "plan"], "a refused document changes nothing");

    // Another app's schema is its own: same key names, nothing shared.
    const billing = await makeApp(app, root, "billing", { type: "object", properties: { plan: { type: "string", enum: ["free", "pro"] }, role: { type: "integer" } } });
    assert.equal((await api(app, billing.credential, "GET", "/schema")).body.properties.role, { type: "integer", "x-chancela-selfVisible": false });
    assert.equal((await api(app, backoffice.credential, "GET", "/schema")).body.properties.plan, { type: "string", maxLength: 4000, "x-chancela-selfVisible": false });

    const log = (await panel(app, root, "GET", "/api/admin/audit?action=app.schema_replaced")).body.entries;
    assert.equal(log.map((entry: any) => [entry.actorType, entry.actor, entry.target, entry.detail.keys]), [["app", "billing", "billing", 2], ["app", "backoffice", "backoffice", 3], ["app", "backoffice", "backoffice", 3]]);
  });

  scenario(tests, "an app reads its own props of a user, whether they administer Chancela, and a 404 for an unknown e-mail", async (app, google) => {
    const root = await rootSession(app, google);
    const backoffice = await makeApp(app, root, "backoffice", BASIC_SCHEMA);
    const billing = await makeApp(app, root, "billing", { type: "object", properties: { plan: { type: "string" } } });
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [backoffice.id]: { usertype: "clerk" }, [billing.id]: { plan: "pro" } } });
    await panel(app, root, "POST", "/api/admin/users", { email: "adm@example.org", isAdmin: true });

    const ana = await api(app, backoffice.credential, "GET", "/users/Ana%40Example.org");
    assert.equal([ana.status, ana.body], [200, { email: "ana@example.org", active: true, admin: false, root: false, props: { role: "user", usertype: "clerk" } }], "billing's plan does not exist for this app");
    assert.equal((await api(app, billing.credential, "GET", "/users/ana@example.org")).body.props, { plan: "pro" });
    assert.equal((await api(app, backoffice.credential, "GET", "/users/adm@example.org")).body, { email: "adm@example.org", active: true, admin: true, root: false, props: { role: "user" } }, "every app is told who administers Chancela");
    assert.equal((await api(app, backoffice.credential, "GET", `/users/${ROOT}`)).body, { email: ROOT, active: true, admin: true, root: true, props: { role: "user" } }, "and who the root is");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/nobody@example.org")).body.error.code, "user_not_found");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/not-an-email")).status, 404);
    assert.equal((await api(app, backoffice.credential, "GET", "/nothing")).status, 404);

    const empty = await makeApp(app, root, "empty");
    assert.equal((await api(app, empty.credential, "GET", "/users/ana@example.org")).body, { email: "ana@example.org", active: true, admin: false, root: false, props: {} }, "an app without a schema sees no prop");
  });

  scenario(tests, "an app writes its own props only with the power to, through its schema, all or nothing", async (app, google) => {
    const root = await rootSession(app, google);
    const schema = { ...BASIC_SCHEMA, properties: { ...BASIC_SCHEMA.properties, level: { type: "integer" } } };
    const backoffice = await makeApp(app, root, "backoffice", schema);
    const billing = await makeApp(app, root, "billing", { type: "object", properties: { tier: { type: "string" } } }, { write: true });
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [billing.id]: { tier: "pro" } } });
    const patch = (props: unknown) => api(app, backoffice.credential, "PATCH", "/users/ana@example.org", { props });
    const stored = async () => Object.fromEntries((await panel(app, root, "GET", "/api/admin/users/ana@example.org")).body.apps.map((item: any) => [item.name, item.props]));

    const unpowered = await patch({ usertype: "manager" });
    assert.equal([unpowered.status, unpowered.body.error.code], [403, "not_allowed"], "writing is a power an administrator grants");
    await panel(app, root, "PATCH", `/api/admin/apps/${backoffice.id}`, { powers: { write: true } });

    const unknown = await patch({ "does.not.exist": 1 });
    assert.equal([unknown.status, unknown.body.error.code, unknown.body.error.key], [422, "unknown_prop", "does.not.exist"]);
    assert.equal((await patch({ tier: "free" })).body.error.code, "unknown_prop", "another app's key is not in this app's schema");
    const invalid = await patch({ usertype: "manager", level: "high" });
    assert.equal([invalid.status, invalid.body.error.code, invalid.body.error.key], [422, "invalid_value", "level"], "a write still goes through the schema");
    assert.equal((await patch({ role: "owner" })).body.error.reason, "not_allowed");
    assert.equal(await stored(), { backoffice: { role: "user" }, billing: { tier: "pro" } }, "all or nothing: nothing was written");

    const done = await patch({ usertype: "manager", level: 3, role: "administrator" });
    assert.equal([done.status, done.body.props], [200, { role: "administrator", usertype: "manager", level: 3 }]);
    assert.equal(await stored(), { backoffice: { role: "administrator", usertype: "manager", level: 3 }, billing: { tier: "pro" } }, "billing's prop was not touched");
    assert.equal((await patch({ usertype: null })).body.props, { role: "administrator", level: 3 }, "null removes an optional key");
    assert.equal((await patch({ role: null })).body.error.code, "required_prop");
    assert.equal((await api(app, backoffice.credential, "PATCH", "/users/ana@example.org", { role: "x" })).status, 400);
    assert.equal((await api(app, backoffice.credential, "PATCH", "/users/nobody@example.org", { props: {} })).status, 404);
    assert.equal((await api(app, billing.credential, "PATCH", "/users/ana@example.org", { props: { tier: "free" } })).body.props, { tier: "free" });
  });

  scenario(tests, "replacing a schema drops what no longer fits, and removes the keys left out, for that app alone", async (app, google) => {
    const root = await rootSession(app, google);
    const backoffice = await makeApp(app, root, "backoffice", BASIC_SCHEMA, { write: true });
    const billing = await makeApp(app, root, "billing", { type: "object", properties: { plan: { type: "string" } } }, { write: true });
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
    await api(app, backoffice.credential, "PATCH", "/users/ana@example.org", { props: { role: "administrator", usertype: "clerk", plan: "gold" } });
    await api(app, billing.credential, "PATCH", "/users/ana@example.org", { props: { plan: "gold" } });

    const narrowed = await defineSchema(app, backoffice.credential, {
      type: "object",
      properties: { role: { type: "string", enum: ["user"], default: "user" }, usertype: { type: "string", enum: ["clerk", "manager"] }, vip: { type: "boolean", default: false } },
      required: ["role"],
    });
    assert.equal(narrowed.body, { ok: true, keys: 3, created: ["vip"], updated: ["role", "usertype"], unchanged: [], removed: ["plan"], dropped: 1 }, "role's value no longer fits; plan is gone");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org")).body.props, { role: "user", usertype: "clerk", vip: false }, "back to the default where the value did not fit, the default where nothing was written");
    assert.equal((await api(app, billing.credential, "GET", "/users/ana@example.org")).body.props, { plan: "gold" }, "another app's prop of the same name is untouched");

    assert.equal((await defineSchema(app, backoffice.credential, { type: "object", properties: {} })).body.removed, ["role", "usertype", "vip"], "an empty schema removes everything");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org")).body.props, {});
    assert.equal((await panel(app, root, "GET", "/api/admin/users/ana@example.org")).body.apps.map((item: any) => item.name), ["billing"], "the panel shows only apps with a schema");
  });

  scenario(tests, "two apps writing at the same time do not undo each other", async (app, google) => {
    const root = await rootSession(app, google);
    const pair = { type: "object", properties: { x: { type: "integer" }, y: { type: "integer" } } };
    const first = await makeApp(app, root, "first", pair, { write: true });
    const second = await makeApp(app, root, "second", pair, { write: true });
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });

    const writes = [];
    for (let round = 1; round <= 5; round++) {
      writes.push(api(app, first.credential, "PATCH", "/users/ana@example.org", { props: { x: round, y: round } }));
      writes.push(api(app, second.credential, "PATCH", "/users/ana@example.org", { props: { x: round, y: round } }));
    }
    for (const answer of await Promise.all(writes)) assert.equal(answer.status, 200);
    const apps = (await panel(app, root, "GET", "/api/admin/users/ana@example.org")).body.apps;
    assert.equal(apps.map((item: any) => Object.keys(item.props).sort()), [["x", "y"], ["x", "y"]], "both apps have their pair");
    for (const item of apps) assert.equal(item.props.x, item.props.y, `${item.name}'s pair was written together`);
  });

  scenario(tests, "a wrong, revoked or rotated credential is refused", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
    const backoffice = await makeApp(app, root, "backoffice");
    const read = (credential: string) => api(app, credential, "GET", "/users/ana@example.org");

    assert.equal((await read(backoffice.credential)).status, 200);
    assert.equal((await read("chk_" + "x".repeat(43))).body.error.code, "unauthorized");
    assert.equal((await app.fetch("/api/v1/users/ana@example.org")).status, 401, "no credential at all");
    assert.equal((await app.fetch("/api/v1/schema", { method: "PUT", body: "{}" })).status, 401);

    const rotated = await panel(app, root, "POST", `/api/admin/apps/${backoffice.id}/rotate`);
    assert.equal((await read(backoffice.credential)).status, 401, "the old credential stops at once");
    assert.equal((await read(rotated.body.credential)).status, 200);

    await panel(app, root, "POST", `/api/admin/apps/${backoffice.id}/revoke`);
    assert.equal((await read(rotated.body.credential)).status, 401, "revoked");
    assert.equal((await panel(app, root, "GET", "/api/admin/apps")).body.apps[0].hasCredential, false);
  });

  scenario(tests, "repeated wrong credentials from one address are slowed down", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
    const backoffice = await makeApp(app, root, "backoffice");
    const guess = (address: string) => api(app, "chk_" + "y".repeat(43), "GET", "/users/ana@example.org", undefined, address);

    for (let attempt = 0; attempt < 20; attempt++) assert.equal((await guess("198.51.100.9")).status, 401);
    assert.equal((await guess("198.51.100.9")).body.error.code, "too_many_attempts");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org", undefined, "198.51.100.9")).status, 429, "that address is refused whatever it sends");
    assert.equal((await api(app, backoffice.credential, "GET", "/users/ana@example.org")).status, 200, "other addresses are not affected");
  });

  scenario(tests, "listing, creating, deactivating, removing and writing need their own power", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
    const plain = await makeApp(app, root, "plain", BASIC_SCHEMA);

    for (const [method, path, body] of [
      ["GET", "/users", undefined], ["POST", "/users", { email: "new@example.org" }],
      ["POST", "/users/ana@example.org/deactivate", undefined], ["DELETE", "/users/ana@example.org", undefined],
      ["PATCH", "/users/ana@example.org", { props: { usertype: "x" } }],
    ] as const) {
      const answer = await api(app, plain.credential, method, path, body);
      assert.equal([answer.status, answer.body.error.code], [403, "not_allowed"], `${method} ${path}`);
    }
    assert.equal((await panel(app, root, "GET", "/api/admin/users")).body.users.length, 2, "nothing happened");
    assert.equal((await api(app, plain.credential, "GET", "/users/ana@example.org")).body.props, { role: "user" }, "reading its own props and defining its schema need no power");
  });

  scenario(tests, "an app with the powers lists, creates, deactivates and removes common users only", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "admin@example.org", isAdmin: true });
    const hr = await makeApp(app, root, "hr", BASIC_SCHEMA, { list: true, create: true, deactivate: true, delete: true });
    const other = await makeApp(app, root, "other", { type: "object", properties: { plan: { type: "string", default: "free" } } });

    const invalid = await api(app, hr.credential, "POST", "/users", { email: "eva@example.org", props: { role: "owner" } });
    assert.equal([invalid.status, invalid.body.error.code, invalid.body.error.key], [422, "invalid_value", "role"], "its props go through its schema");
    const created = await api(app, hr.credential, "POST", "/users", { email: "Eva@Example.org", isAdmin: true, props: { usertype: "clerk" } });
    assert.equal([created.status, created.body], [201, { email: "eva@example.org", active: true, admin: false, root: false, props: { role: "user", usertype: "clerk" } }], "the other keys get the default");
    assert.equal((await panel(app, root, "GET", "/api/admin/users/eva@example.org")).body.isAdmin, false, "an app never creates an administrator");
    assert.equal((await api(app, other.credential, "GET", "/users/eva@example.org")).body.props, { plan: "free" }, "for the other apps the new user is at their defaults");
    assert.equal((await api(app, hr.credential, "POST", "/users", { email: "eva@example.org" })).body.error.code, "user_exists");
    assert.equal((await api(app, hr.credential, "POST", "/users", { email: "nope" })).body.error.code, "invalid_email");

    for (let index = 0; index < 3; index++) await api(app, hr.credential, "POST", "/users", { email: `user${index}@example.org` });
    const first = await api(app, hr.credential, "GET", "/users?limit=4");
    assert.equal(first.body.users.map((user: any) => [user.email, user.admin, user.root]), [["admin@example.org", true, false], ["eva@example.org", false, false], [ROOT, true, true], ["user0@example.org", false, false]]);
    for (const user of first.body.users) assert.equal(Object.keys(user), ["email", "active", "admin", "root", "props"]);
    assert.equal(first.body.users[1].props, { role: "user", usertype: "clerk" });
    const second = await api(app, hr.credential, "GET", `/users?limit=4&cursor=${encodeURIComponent(first.body.next_cursor)}`);
    assert.equal([second.body.users.map((user: any) => user.email), second.body.next_cursor], [["user1@example.org", "user2@example.org"], null], "the list is paginated");

    for (const email of ["admin@example.org", ROOT]) {
      assert.equal((await api(app, hr.credential, "POST", `/users/${email}/deactivate`)).body.error.code, "user_protected", email);
      assert.equal((await api(app, hr.credential, "DELETE", `/users/${email}`)).body.error.code, "user_protected", email);
    }

    assert.equal((await api(app, hr.credential, "POST", "/users/eva@example.org/deactivate")).body, { email: "eva@example.org", active: false, admin: false, root: false, props: {} });
    assert.equal((await api(app, hr.credential, "GET", "/users/eva@example.org")).body, { email: "eva@example.org", active: false, admin: false, root: false, props: {} }, "a deactivated user answers without props");
    await panel(app, root, "PATCH", `/api/admin/apps/${hr.id}`, { powers: { list: true, create: true, deactivate: true, delete: true, write: true } });
    assert.equal((await api(app, hr.credential, "PATCH", "/users/eva@example.org", { props: { usertype: "x" } })).body.error.code, "user_inactive");
    assert.equal((await panel(app, root, "GET", "/api/admin/users/eva@example.org")).body.apps[0].props.usertype, "clerk", "but the props are kept");

    assert.equal((await api(app, hr.credential, "DELETE", "/users/eva@example.org")).body, { email: "eva@example.org", deleted: true });
    assert.equal((await api(app, hr.credential, "GET", "/users/eva@example.org")).status, 404);
  });

  scenario(tests, "an app removes at most 30 users per hour", async (app, google) => {
    const root = await rootSession(app, google);
    const cleaner = await makeApp(app, root, "cleaner", null, { create: true, delete: true });
    await Promise.all(Array.from({ length: 31 }, (_, index) => api(app, cleaner.credential, "POST", "/users", { email: `user${index}@example.org` })));
    for (let index = 0; index < 30; index++) assert.equal((await api(app, cleaner.credential, "DELETE", `/users/user${index}@example.org`)).status, 200);
    const over = await api(app, cleaner.credential, "DELETE", "/users/user30@example.org");
    assert.equal([over.status, over.body.error.code], [429, "delete_limit"]);
    assert.equal((await panel(app, root, "GET", "/api/admin/users/user30@example.org")).status, 200, "the user is still there");
  });
}
