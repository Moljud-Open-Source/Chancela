import type { Tests } from "../deps/testing.ts";
import { parseDefinition, type KeyDef, type Schema } from "./schema.ts";
import { fromJsonSchema, toJsonSchema } from "./schema-json.ts";
import { api, BASIC_SCHEMA, makeApp, panel, rootSession, scenario } from "./testkit.ts";

export default function (tests: Tests) {
  const { test, assert } = tests;
  const key = (input: Record<string, unknown>) => parseDefinition(input.key, input) as KeyDef;
  const schemaOf = (...defs: KeyDef[]): Schema => new Map(defs.map((def) => [def.key, def]));

  const sample = schemaOf(
    key({ key: "role", type: "string", required: true, default: "user", allowed: ["user", "administrator"], selfVisible: true, description: "Who the person is" }),
    key({ key: "backoffice.nick", type: "string", maxLength: 12 }),
    key({ key: "age", type: "integer" }),
    key({ key: "score", type: "number", default: 1.5 }),
    key({ key: "vip", type: "boolean", required: true, default: false }),
    key({ key: "tags", type: "string[]", allowed: ["a", "b"], default: ["a"] }),
  );

  test("the export is a JSON Schema of the props, and importing it gives back the same keys, in order", () => {
    const doc = toJsonSchema(sample);
    assert.equal(doc.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal([doc.type, doc.additionalProperties, doc.required], ["object", false, ["role", "vip"]]);
    const properties = doc.properties as Record<string, unknown>;
    assert.equal(properties.role, {
      type: "string", enum: ["user", "administrator"], maxLength: 4000, description: "Who the person is", default: "user", "x-chancela-selfVisible": true,
    }, "the general length limit is written out, so another validator applies it too");
    assert.equal(properties.tags, { type: "array", items: { type: "string", enum: ["a", "b"], maxLength: 4000 }, maxItems: 200, default: ["a"], "x-chancela-selfVisible": false });
    assert.equal(properties.age, { type: "integer", "x-chancela-selfVisible": false });

    const back = JSON.parse(JSON.stringify(doc));
    assert.equal(fromJsonSchema(back), [...sample.values()], "a round trip through text changes nothing");
  });

  test("an import refuses what Chancela could not enforce, instead of ignoring it", () => {
    const doc = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "object", properties, ...extra });
    assert.equal(fromJsonSchema([]), { code: "invalid_file" });
    assert.equal(fromJsonSchema({ type: "object" }), { code: "invalid_file" }, "there must be a list of properties");
    assert.equal(fromJsonSchema(doc({ name: { type: "string", pattern: "^a" } })), { code: "unsupported_keyword", key: "name", keyword: "pattern" });
    assert.equal(fromJsonSchema(doc({ age: { type: "integer", minimum: 0 } })), { code: "unsupported_keyword", key: "age", keyword: "minimum" });
    assert.equal(fromJsonSchema(doc({ address: { type: "object" } })), { code: "invalid_type", key: "address" }, "nothing nests");
    assert.equal(fromJsonSchema(doc({ name: { type: ["string", "null"] } })), { code: "invalid_type", key: "name" });
    assert.equal(fromJsonSchema(doc({ ids: { type: "array", items: { type: "integer" } } })), { code: "invalid_type", key: "ids" }, "a list holds only texts");
    assert.equal(fromJsonSchema(doc({ tags: { type: "array", items: { type: "string" }, maxItems: 5 } })), { code: "unsupported_keyword", key: "tags", keyword: "maxItems" });
    assert.equal(fromJsonSchema(doc({ tags: { type: "array", items: { type: "string", format: "email" } } })), { code: "unsupported_keyword", key: "tags", keyword: "items.format" });
    assert.equal(fromJsonSchema(doc({ role: { type: "string", enum: [] } })), { code: "invalid_allowed", key: "role" }, "an empty list would accept nothing");
    assert.equal(fromJsonSchema(doc({ age: { type: "integer", enum: [1, 2] } })), { code: "invalid_allowed", key: "age" });
    assert.equal(fromJsonSchema(doc({ role: { type: "string", enum: ["a"], default: "b" } })), { code: "invalid_default", key: "role" });
    assert.equal(fromJsonSchema(doc({ "has space": { type: "string" } })), { code: "invalid_key_name", key: "has space" });
    assert.equal(fromJsonSchema(doc({ role: { type: "string" } }, { required: ["other"] })), { code: "invalid_required", key: "other" });
    assert.equal(fromJsonSchema(doc({}, { additionalProperties: true })), { code: "unsupported_keyword", keyword: "additionalProperties" }, "Chancela always refuses a prop outside the schema");
    assert.equal(fromJsonSchema(doc({}, { allOf: [] })), { code: "unsupported_keyword", keyword: "allOf" });
    assert.equal(fromJsonSchema(doc({ role: { type: "string", maxLength: 4000 } })), [key({ key: "role", type: "string" })], "the general limit reads as no limit of its own");
  });

  scenario(tests, "what an app defines is what the file says, both ways", async (app, google) => {
    const root = await rootSession(app, google);
    const portal = await makeApp(app, root, "portal", BASIC_SCHEMA);
    await panel(app, root, "POST", "/api/admin/users", { email: "ana@example.org", props: { [portal.id]: { plan: "gold" } } });

    const response = await app.fetch(`/api/admin/apps/${portal.id}/schema`, { headers: { Cookie: root } });
    assert.equal([response.status, response.headers.get("Content-Type")], [200, "application/schema+json; charset=utf-8"]);
    const file: any = await response.json();
    assert.equal([file.$schema, file.title, Object.keys(file.properties), file.required, file.additionalProperties], ["https://json-schema.org/draft/2020-12/schema", "portal props", ["role", "usertype", "plan"], ["role"], false]);
    assert.equal(file.properties.role["x-chancela-selfVisible"], true);
    assert.equal((await app.fetch(`/api/admin/apps/${portal.id}/schema`)).status, 401, "only an administrator exports");
    assert.equal((await api(app, portal.credential, "GET", "/schema")).body, file, "the app reads the same document");

    const same = await api(app, portal.credential, "PUT", "/schema", file);
    assert.equal(same.body, { ok: true, keys: 3, created: [], updated: [], unchanged: ["role", "usertype", "plan"], removed: [], dropped: 0 }, "sending it back changes nothing");

    file.properties.plan.enum = ["free", "pro"];
    file.properties.team = { type: "string", default: "none" };
    file.required.push("team");
    const changed = await api(app, portal.credential, "PUT", "/schema", file);
    assert.equal(changed.body, { ok: true, keys: 4, created: ["team"], updated: ["plan"], unchanged: ["role", "usertype"], removed: [], dropped: 1 }, "gold no longer fits: it was dropped");
    assert.equal((await api(app, portal.credential, "GET", "/users/ana@example.org")).body.props, { role: "user", team: "none" });

    file.properties.vip = { type: "boolean" };
    file.required.push("vip");
    const refused = (await api(app, portal.credential, "PUT", "/schema", file)).body.error;
    assert.equal([refused.code, refused.reason, refused.key], ["invalid_schema", "required_needs_default", "vip"]);
    const unsupported = (await api(app, portal.credential, "PUT", "/schema", { properties: { x: { type: "string", pattern: "a" } } })).body.error;
    assert.equal([unsupported.code, unsupported.reason, unsupported.key, unsupported.keyword], ["invalid_schema", "unsupported_keyword", "x", "pattern"]);
  });
}
