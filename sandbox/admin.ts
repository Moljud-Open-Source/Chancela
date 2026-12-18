import type { Database } from "../deps/databases.ts";
import type { Handler } from "../deps/server.ts";
import { APP_COLUMNS, newAppId, newCredential, POWERS, powersOf, type AppRow, type Power } from "./apps.ts";
import { auditStatement, listAudit, type Actor } from "./audit.ts";
import { photoResponse } from "./photos.ts";
import { likeText, type Statement } from "./db.ts";
import { allSchemasStatement, loadSchema, planProps, propsStatements, replaceSchema, schemasByApp, type KeyDef } from "./schema.ts";
import { fromJsonSchema, toJsonSchema } from "./schema-json.ts";
import { clientAddress, isObject, isOwnRequest, normalizeEmail, readObject } from "./security.ts";
import { viewerOf, type Viewer } from "./sessions.ts";
import { MAX_ORIGINS, parseOrigin } from "./sso.ts";
import {
  createUserStatements, deleteUserStatements, findUser, loadAppProps, rootState, setActiveStatements, touchStatement, USER_COLUMNS, type AppProps, type UserRow,
} from "./users.ts";

// The routes behind the administrator's panel, under /api/admin/. Errors are
// codes: the panel translates them.

type Route = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, handler: Handler) => void;
type Call = { viewer: Viewer; actor: Actor };

const fail = (status: number, error: string, extra: Record<string, unknown> = {}) => Response.json({ error, ...extra }, { status });

export function registerAdmin(route: Route, db: () => Database, rootEmail: () => string | null, publicOrigin: () => string | null) {
  /**
   * Runs `handler` only for the root or an administrator. A call that changes
   * data must also come from Chancela's own pages (see `isOwnRequest`).
   */
  const admin = (handler: (call: Call, request: Request, params: Record<string, string>) => Promise<Response>): Handler =>
    async (request, params) => {
      if (request.method !== "GET" && !isOwnRequest(request, publicOrigin())) return fail(403, "bad_origin");
      const viewer = await viewerOf(db(), request, rootEmail());
      if (!viewer) return fail(401, "signed_out");
      if (viewer.role === "user") return fail(403, "not_admin");
      return handler({ viewer, actor: { type: "admin", id: viewer.email, ip: clientAddress(request) } }, request, params);
    };

  const userView = (user: UserRow, apps?: AppProps[]) => ({
    email: user.email, isAdmin: user.is_admin === 1, active: user.active === 1, root: rootState(user, rootEmail()),
    googleLinked: user.google_sub !== null, photoAt: user.photo_at, createdAt: user.created_at, updatedAt: user.updated_at,
    ...(apps ? { apps: apps.map(({ id, name, keys, props }) => ({ id, name, keys, props })) } : {}),
  });

  /**
   * The props an administrator sends for one user: `{ appId: { key: value } }`,
   * one object per app, each planned against that app's schema. The result
   * is the statements to run and, per app name, what changes; or the error.
   */
  const planAll = (apps: AppProps[], email: string, given: unknown): { statements: Statement[]; changes: Record<string, unknown> } | { error: string; extra: Record<string, unknown> } => {
    if (given === undefined) return { statements: [], changes: {} };
    if (!isObject(given)) return { error: "invalid_body", extra: {} };
    const statements: Statement[] = [];
    const changes: Record<string, unknown> = {};
    for (const [appId, wanted] of Object.entries(given)) {
      const app = apps.find((item) => item.id === appId);
      if (!app) return { error: "app_not_found", extra: { key: appId } };
      const plan = planProps(app.schema, app.props, wanted);
      if (!plan.ok) return { error: plan.code, extra: { app: app.name, key: plan.key, problem: plan.problem } };
      if (Object.keys(plan.changes).length === 0) continue;
      statements.push(...propsStatements(app.id, email, plan));
      changes[app.name] = plan.changes;
    }
    return { statements, changes };
  };

  // ---- Users ----------------------------------------------------------------

  route("GET", "/api/admin/users", admin(async (_call, request) => {
    const query = new URL(request.url).searchParams;
    const rows = await db().query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email > ? AND email LIKE ? ESCAPE '\\' ORDER BY email LIMIT 51`,
      query.get("after") ?? "", `%${likeText((query.get("q") ?? "").trim().toLowerCase())}%`,
    );
    const page = rows.slice(0, 50);
    return Response.json({ users: page.map((user) => userView(user)), next: rows.length > 50 ? page[page.length - 1].email : null });
  }));

  // `props` is `{ appId: { key: value } }`: the props of each app for the new user, when some differ from the defaults.
  route("POST", "/api/admin/users", admin(async ({ actor }, request) => {
    const body = await readObject(request);
    const email = normalizeEmail(body?.email);
    if (!body || !email) return fail(422, "invalid_email");
    const isAdmin = body.isAdmin === true;
    if (await findUser(db(), email)) return fail(409, "user_exists");
    const planned = planAll(await loadAppProps(db(), email), email, body.props);
    if ("error" in planned) return fail(planned.error === "invalid_body" ? 400 : 422, planned.error, planned.extra);
    try {
      await db().batch([
        ...createUserStatements(email, isAdmin), ...planned.statements,
        auditStatement(actor, "user.created", email, { isAdmin, ...(Object.keys(planned.changes).length ? { props: planned.changes } : {}) }),
      ]);
    } catch {
      return fail(409, "user_exists");
    }
    return Response.json({ email }, { status: 201 });
  }));

  // The user, with what every app that has a schema sees of them.
  route("GET", "/api/admin/users/:email", admin(async (_call, _request, params) => {
    const user = await findUser(db(), params.email);
    return user ? Response.json(userView(user, await loadAppProps(db(), user.email))) : fail(404, "user_not_found");
  }));

  // One call may change the props (per app), promote/demote, activate/deactivate,
  // release the Google account or convert a stale root: all or nothing.
  route("PATCH", "/api/admin/users/:email", admin(async ({ viewer, actor }, request, params) => {
    const body = await readObject(request);
    if (!body) return fail(400, "invalid_body");
    const user = await findUser(db(), params.email);
    if (!user) return fail(404, "user_not_found");
    const root = rootState(user, rootEmail());
    const statements: Statement[] = [];

    if (body.convertRoot === true) {
      if (root !== "stale") return fail(409, "not_stale_root");
      statements.push(
        ["UPDATE users SET authorized_by_environment = 0 WHERE email = ?", user.email],
        auditStatement(actor, "root.converted", user.email),
      );
    }
    for (const field of ["isAdmin", "active"] as const) {
      const wanted = body[field];
      if (typeof wanted !== "boolean" || wanted === (user[field === "isAdmin" ? "is_admin" : "active"] === 1)) continue;
      // The root cannot be demoted or deactivated: its power is the variable, not a row.
      if (root === "current") return fail(409, "root_protected");
      if (root === "stale" && body.convertRoot !== true) return fail(409, "root_stale");
      if (user.email === viewer.email) return fail(409, "cannot_change_self");
      if (field === "isAdmin") {
        statements.push(["UPDATE users SET is_admin = ? WHERE email = ?", wanted, user.email], auditStatement(actor, wanted ? "user.promoted" : "user.demoted", user.email));
      } else {
        statements.push(...setActiveStatements(user.email, wanted), auditStatement(actor, wanted ? "user.activated" : "user.deactivated", user.email));
      }
    }
    if (body.unlinkGoogle === true && user.google_sub !== null) {
      statements.push(["UPDATE users SET google_sub = NULL WHERE email = ?", user.email], auditStatement(actor, "user.google_unlinked", user.email));
    }
    if (body.props !== undefined) {
      const planned = planAll(await loadAppProps(db(), user.email), user.email, body.props);
      if ("error" in planned) return fail(planned.error === "invalid_body" ? 400 : 422, planned.error, planned.extra);
      if (planned.statements.length > 0) {
        statements.push(...planned.statements, auditStatement(actor, "user.props_changed", user.email, { changes: planned.changes }));
      }
    }
    if (statements.length > 0) await db().batch([...statements, touchStatement(user.email)]);
    return Response.json({ email: user.email });
  }));

  route("DELETE", "/api/admin/users/:email", admin(async ({ viewer, actor }, _request, params) => {
    const user = await findUser(db(), params.email);
    if (!user) return fail(404, "user_not_found");
    if (rootState(user, rootEmail()) === "current") return fail(409, "root_protected");
    if (user.email === viewer.email) return fail(409, "cannot_change_self");
    await db().batch([...deleteUserStatements(user.email), auditStatement(actor, "user.deleted", user.email)]);
    return Response.json({ email: user.email });
  }));

  // An administrator sees anyone's photo. It is the one of the person's Google account: nobody changes it here.
  route("GET", "/api/admin/users/:email/photo", admin(async (_call, _request, params) =>
    (await photoResponse(db(), params.email)) ?? fail(404, "photo_not_found")));

  // ---- Apps -----------------------------------------------------------------

  const appView = (app: AppRow, schema: KeyDef[], origins: string[]) => ({
    id: app.id, name: app.name, keyPrefix: app.key_prefix, hasCredential: app.key_hash !== null,
    powers: powersOf(app), allowTokens: app.allow_tokens === 1, schema, createdAt: app.created_at, rotatedAt: app.rotated_at, origins,
  });

  const appName = (value: unknown): string | null => {
    const name = typeof value === "string" ? value.trim() : "";
    return name.length >= 1 && name.length <= 60 ? name : null;
  };

  // `sso.origin` is the address the apps call: the public one when the
  // installation sets it, otherwise the one the panel is open at now.
  route("GET", "/api/admin/apps", admin(async (_call, request) => {
    const [apps, keys, origins] = await db().batch([
      [`SELECT ${APP_COLUMNS} FROM apps ORDER BY name`],
      allSchemasStatement,
      ["SELECT app_id, origin FROM app_origins ORDER BY origin"],
    ]);
    const schemas = schemasByApp(keys);
    const of = (app: AppRow) => origins.filter((row) => row.app_id === app.id).map((row) => row.origin as string);
    return Response.json({
      apps: (apps as AppRow[]).map((app) => appView(app, [...(schemas.get(app.id)?.values() ?? [])], of(app))),
      sso: { origin: publicOrigin() ?? new URL(request.url).origin },
    });
  }));

  // The answer carries the credential in plain text: the only time it is ever shown.
  route("POST", "/api/admin/apps", admin(async ({ actor }, request) => {
    const name = appName((await readObject(request))?.name);
    if (!name) return fail(422, "invalid_name");
    const id = newAppId();
    const credential = await newCredential();
    try {
      await db().batch([
        ["INSERT INTO apps (id, name, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?, ?)", id, name, credential.hash, credential.prefix, Date.now()],
        auditStatement(actor, "app.created", name, { prefix: credential.prefix }),
      ]);
    } catch {
      return fail(409, "app_exists");
    }
    return Response.json({ id, credential: credential.plain }, { status: 201 });
  }));

  const findApp = async (id: string) => (await db().query<AppRow>(`SELECT ${APP_COLUMNS} FROM apps WHERE id = ?`, id))[0] ?? null;

  // Replaces the name, the powers and the list of the app's sites, each only when sent.
  route("PATCH", "/api/admin/apps/:id", admin(async ({ actor }, request, params) => {
    const body = await readObject(request);
    if (!body) return fail(400, "invalid_body");
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    const statements: Statement[] = [];
    const detail: Record<string, unknown> = {};

    if (body.name !== undefined) {
      const name = appName(body.name);
      if (!name) return fail(422, "invalid_name");
      if (name !== app.name) {
        statements.push(["UPDATE apps SET name = ? WHERE id = ?", name, app.id]);
        detail.name = name;
      }
    }
    if (isObject(body.powers)) {
      const given = body.powers;
      const wanted = Object.fromEntries((Object.keys(POWERS) as Power[]).map((power) => [power, given[power] === true])) as Record<Power, boolean>;
      statements.push([`UPDATE apps SET ${(Object.keys(POWERS) as Power[]).map((power) => `${POWERS[power]} = ?`).join(", ")} WHERE id = ?`,
        ...(Object.keys(POWERS) as Power[]).map((power) => wanted[power]), app.id]);
      detail.powers = wanted;
    }
    if (typeof body.allowTokens === "boolean" && body.allowTokens !== (app.allow_tokens === 1)) {
      // Switching it off also revokes the tokens people already made for this app.
      statements.push(["UPDATE apps SET allow_tokens = ? WHERE id = ?", body.allowTokens, app.id]);
      if (!body.allowTokens) statements.push(["DELETE FROM api_tokens WHERE app_id = ?", app.id]);
      detail.allowTokens = body.allowTokens;
    }
    if (Array.isArray(body.origins)) {
      const origins = new Set<string>();
      for (const value of body.origins) {
        const origin = parseOrigin(value);
        if (!origin) return fail(422, "invalid_origin", { key: String(value).slice(0, 200) });
        origins.add(origin);
      }
      if (origins.size > MAX_ORIGINS) return fail(422, "too_many_origins");
      statements.push(["DELETE FROM app_origins WHERE app_id = ?", app.id]);
      for (const origin of origins) statements.push(["INSERT INTO app_origins (app_id, origin) VALUES (?, ?)", app.id, origin]);
      detail.origins = [...origins];
    }
    if (statements.length > 0) {
      try {
        await db().batch([...statements, auditStatement(actor, "app.updated", app.name, detail)]);
      } catch {
        return fail(409, "app_exists");
      }
    }
    return Response.json({ id: app.id });
  }));

  // The app's schema as a JSON Schema file, the specification of its props (see schema-json.ts).
  route("GET", "/api/admin/apps/:id/schema", admin(async (_call, _request, params) => {
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    return new Response(JSON.stringify(toJsonSchema(await loadSchema(db(), app.id), `${app.name} props`), null, 2) + "\n", {
      headers: { "Content-Type": "application/schema+json; charset=utf-8", "Content-Disposition": `attachment; filename="${app.name.replace(/[^A-Za-z0-9_-]+/g, "-")}-schema.json"` },
    });
  }));

  // An administrator loads the app's schema from a file, exactly as the app
  // would through the API: the whole schema is replaced (see `replaceSchema`).
  route("PUT", "/api/admin/apps/:id/schema", admin(async ({ actor }, request, params) => {
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    const body = await readObject(request);
    if (!body) return fail(422, "invalid_file");
    const defs = fromJsonSchema(body);
    if (!Array.isArray(defs)) return fail(422, defs.code, { key: defs.key, keyword: defs.keyword });
    const result = await replaceSchema(db(), app.id, defs, (done) => auditStatement(actor, "app.schema_replaced", app.name, { ...done, keys: defs.length }));
    return Response.json({ ok: true, keys: defs.length, ...result });
  }));

  // Rotating replaces the credential (the old one stops working at once);
  // revoking leaves the app with none.
  route("POST", "/api/admin/apps/:id/rotate", admin(async ({ actor }, _request, params) => {
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    const credential = await newCredential();
    await db().batch([
      ["UPDATE apps SET key_hash = ?, key_prefix = ?, rotated_at = ? WHERE id = ?", credential.hash, credential.prefix, Date.now(), app.id],
      auditStatement(actor, "app.credential_rotated", app.name, { prefix: credential.prefix }),
    ]);
    return Response.json({ id: app.id, credential: credential.plain });
  }));

  route("POST", "/api/admin/apps/:id/revoke", admin(async ({ actor }, _request, params) => {
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    await db().batch([
      ["UPDATE apps SET key_hash = NULL, key_prefix = NULL, rotated_at = ? WHERE id = ?", Date.now(), app.id],
      auditStatement(actor, "app.credential_revoked", app.name),
    ]);
    return Response.json({ id: app.id });
  }));

  // Deleting an app takes its schema and every value it kept about people with it.
  route("DELETE", "/api/admin/apps/:id", admin(async ({ actor }, _request, params) => {
    const app = await findApp(params.id);
    if (!app) return fail(404, "app_not_found");
    await db().batch([
      ["DELETE FROM app_user_props WHERE app_id = ?", app.id],
      ["DELETE FROM app_schema_keys WHERE app_id = ?", app.id],
      ["DELETE FROM app_origins WHERE app_id = ?", app.id],
      ["DELETE FROM session_tokens WHERE app_id = ?", app.id],
      ["DELETE FROM login_codes WHERE app_id = ?", app.id],
      ["DELETE FROM api_tokens WHERE app_id = ?", app.id],
      ["DELETE FROM apps WHERE id = ?", app.id],
      auditStatement(actor, "app.deleted", app.name),
    ]);
    return Response.json({ id: app.id });
  }));

  // ---- Audit log (read only) --------------------------------------------------

  route("GET", "/api/admin/audit", admin(async (_call, request) => {
    const query = new URL(request.url).searchParams;
    return Response.json(await listAudit(db(), {
      actor: query.get("actor") ?? undefined, action: query.get("action") ?? undefined, target: query.get("target") ?? undefined,
      before: Number(query.get("before")) || undefined, limit: 50,
    }));
  }));
}
