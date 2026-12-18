import type { Tests } from "../deps/testing.ts";
import { api, BASIC_SCHEMA, makeApp, panel, ROOT, rootSession, scenario, SECRETS } from "./testkit.ts";

export default function (tests: Tests) {
  const { assert } = tests;

  scenario(tests, "the audit log records who did what, to whom, and from where", async (app, google) => {
    const root = await rootSession(app, google);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org" });
    const backoffice = await makeApp(app, root, "backoffice", BASIC_SCHEMA, { deactivate: true, write: true });
    await api(app, backoffice.credential, "PATCH", "/users/ana@example.org", { props: { usertype: "clerk" } });
    await api(app, backoffice.credential, "POST", "/users/ana@example.org/deactivate");
    await panel(app, root, "PATCH", "/api/admin/users/ana@example.org", { active: true, isAdmin: true });
    await panel(app, root, "POST", `/api/admin/apps/${backoffice.id}/rotate`);
    await panel(app, root, "DELETE", "/api/admin/users/ana@example.org");

    const { body } = await panel(app, root, "GET", "/api/admin/audit");
    const actions = body.entries.map((entry: any) => entry.action).reverse();
    assert.equal(actions, [
      "root.changed", "login.accepted", "user.created", "app.created", "app.updated", "app.schema_replaced",
      "user.props_changed", "user.deactivated", "user.promoted", "user.activated", "app.credential_rotated", "user.deleted",
    ]);

    const written = body.entries.find((entry: any) => entry.action === "user.props_changed");
    assert.equal([written.actorType, written.actor, written.target, written.ip], ["app", "backoffice", "ana@example.org", "203.0.113.7"], "a write by an app names the app");
    assert.equal(written.detail, { app: "backoffice", changes: { usertype: { from: null, to: "clerk" } } }, "each key changed is recorded, under the app");
    const deleted = body.entries.find((entry: any) => entry.action === "user.deleted");
    assert.equal([deleted.actorType, deleted.actor], ["admin", ROOT]);

    const byApp = await panel(app, root, "GET", "/api/admin/audit?actor=backoffice");
    assert.equal(byApp.body.entries.map((entry: any) => entry.action), ["user.deactivated", "user.props_changed", "app.schema_replaced"], "filtered by who");
    const onAna = await panel(app, root, "GET", "/api/admin/audit?target=ana@&action=user.");
    assert.equal(onAna.body.entries.length, 6, "filtered by target and kind of action");
  });

  scenario(tests, "the audit log never holds a secret, credential or token, and cannot be changed", async (app, google) => {
    const root = await rootSession(app, google);
    const backoffice = await makeApp(app, root, "backoffice");
    const rotated = await panel(app, root, "POST", `/api/admin/apps/${backoffice.id}/rotate`);
    await api(app, "chk_" + "z".repeat(43), "GET", "/users/x@example.org");

    const log = JSON.stringify((await panel(app, root, "GET", "/api/admin/audit")).body);
    for (const secret of [backoffice.credential, rotated.body.credential, root.split("=")[1], SECRETS.CHANCELA_GOOGLE_CLIENT_SECRET, "test-code"]) {
      assert(!log.includes(secret), "a secret value is not in the log");
    }
    assert(log.includes(backoffice.credential.slice(0, 10)), "only the prefix that identifies the credential");

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      assert.equal((await panel(app, root, method, "/api/admin/audit", {})).status, 404, `no ${method} on the log`);
    }
  });

  scenario(tests, "the audit log is paginated, newest first", async (app, google) => {
    const root = await rootSession(app, google);
    for (let index = 0; index < 55; index++) await panel(app, root, "POST", "/api/admin/users", { email: `user${index}@example.org` });
    const first = (await panel(app, root, "GET", "/api/admin/audit")).body;
    assert.equal([first.entries.length, first.entries[0].target], [50, "user54@example.org"]);
    const second = (await panel(app, root, "GET", `/api/admin/audit?before=${first.next}`)).body;
    assert.equal([second.entries.length, second.next], [7, null]);
  });
}
