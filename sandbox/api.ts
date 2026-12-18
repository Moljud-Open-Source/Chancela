import type { Database } from "../deps/databases.ts";
import type { Handler } from "../deps/server.ts";
import { apiError, authenticate, POWERS, type AppRow, type Power } from "./apps.ts";
import { auditStatement, type Actor } from "./audit.ts";
import { defaultProps, planProps, propsOf, propsStatements, replaceSchema, type PropsError, type Schema } from "./schema.ts";
import { fromJsonSchema, toJsonSchema } from "./schema-json.ts";
import { clientAddress, isObject, normalizeEmail, readObject } from "./security.ts";
import { appCookie, checkSession, loginUrl, returnFor } from "./sso.ts";
import { checkApiToken, TOKEN_PATTERN } from "./tokens.ts";
import { DELETE_LIMIT, DELETE_WINDOW, hit, unhit } from "./throttle.ts";
import {
  createUserStatements, deleteUserStatements, findUser, isProtected, loadUser, propsFromRows, setActiveStatements, standing,
  touchStatement, USER_COLUMNS, type UserRow,
} from "./users.ts";

// The API for the apps, under /api/v1/. It is not translated: every error has
// a fixed code in English (what the app should check) and a message in
// English for whoever is debugging.

type Route = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, handler: Handler) => void;
type Call = { app: AppRow; schema: Schema; actor: Actor };

const notFound = () => apiError(404, "user_not_found", "There is no user with this e-mail.");
const forbidden = (power: string) => apiError(403, "not_allowed", `This app is not allowed to ${power}.`);
const protectedUser = () => apiError(403, "user_protected", "This user cannot be changed by apps.");

/**
 * What an app sees of a user: whether they are an administrator (or the root)
 * of Chancela, and the app's own props about them. A deactivated user has no
 * props and is not an administrator of anything.
 */
function view(user: Pick<UserRow, "email" | "active" | "is_admin" | "authorized_by_environment">, props: Record<string, unknown>, rootEmail: string | null) {
  const active = user.active === 1;
  const { admin, root } = active ? standing(user, rootEmail) : { admin: false, root: false };
  return { email: user.email, active, admin, root, props: active ? props : {} };
}

function propsProblem(problem: PropsError): Response {
  const messages: Record<PropsError["code"], string> = {
    unknown_prop: "This prop is not in the schema of this app.",
    invalid_value: "The value does not fit the schema of this prop.",
    required_prop: "This prop is required and cannot be removed.",
    props_too_large: "The props of one user are limited to 64,000 characters.",
  };
  return apiError(422, problem.code, messages[problem.code], { ...(problem.key ? { key: problem.key } : {}), ...(problem.problem ? { reason: problem.problem } : {}) });
}

export function registerApi(route: Route, db: () => Database, rootEmail: () => string | null, publicOrigin: () => string | null) {
  /** Runs `handler` only for a valid credential (and, when asked, only for an app that holds `power`). */
  const api = (power: Power | null, doing: string, handler: (call: Call, request: Request, params: Record<string, string>) => Promise<Response>): Handler =>
    async (request, params) => {
      const found = await authenticate(db(), request);
      if (found instanceof Response) return found;
      if (power && found.app[POWERS[power]] !== 1) return forbidden(doing);
      return handler({ ...found, actor: { type: "app", id: found.app.name, ip: clientAddress(request) } }, request, params);
    };

  // ---- The app's own schema ------------------------------------------------------

  route("GET", "/api/v1/schema", api(null, "", async ({ app, schema }) => Response.json(toJsonSchema(schema, `${app.name} props`))));

  // The app defines (or redefines) the props it keeps about people: a JSON
  // Schema document, in the form `GET /schema` answers. It replaces the whole
  // schema: a key left out is removed with its values, and a stored value that
  // no longer fits falls back to the key's default. Sending the same document
  // again changes nothing, so an app can do it at every start.
  route("PUT", "/api/v1/schema", api(null, "", async ({ app, actor }, request) => {
    const body = await readObject(request);
    if (!body) return apiError(400, "invalid_body", "Send a JSON Schema document (type object, with properties).");
    const defs = fromJsonSchema(body);
    if (!Array.isArray(defs)) {
      return apiError(422, "invalid_schema", "The document is not a schema Chancela can apply.", {
        reason: defs.code, ...(defs.key ? { key: defs.key } : {}), ...(defs.keyword ? { keyword: defs.keyword } : {}),
      });
    }
    const result = await replaceSchema(db(), app.id, defs, (done) => auditStatement(actor, "app.schema_replaced", app.name, { ...done, keys: defs.length }));
    return Response.json({ ok: true, keys: defs.length, ...result });
  }));

  // ---- Users ---------------------------------------------------------------------

  route("GET", "/api/v1/users", api("list", "list users", async ({ app, schema }, request) => {
    const query = new URL(request.url).searchParams;
    const limit = Math.min(Math.max(Number(query.get("limit")) || 50, 1), 100);
    const rows = await db().query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE email > ? ORDER BY email LIMIT ?`, query.get("cursor") ?? "", limit + 1,
    );
    const page = rows.slice(0, limit);
    const stored = new Map<string, unknown[]>();
    if (page.length > 0) {
      const values = await db().query<{ email: string }>(
        "SELECT email, key, value FROM app_user_props WHERE app_id = ? AND email >= ? AND email <= ?", app.id, page[0].email, page[page.length - 1].email,
      );
      for (const row of values) stored.set(row.email, [...(stored.get(row.email) ?? []), row]);
    }
    return Response.json({
      users: page.map((user) => view(user, propsOf(schema, propsFromRows(stored.get(user.email) ?? [])), rootEmail())),
      next_cursor: rows.length > limit ? page[page.length - 1].email : null,
    });
  }));

  // The app may fill its own props of the person it creates; everything else starts at the defaults.
  route("POST", "/api/v1/users", api("create", "create users", async ({ app, schema, actor }, request) => {
    const body = await readObject(request);
    if (!body) return apiError(400, "invalid_body", "Send a JSON object with 'email' and, optionally, 'props'.");
    const email = normalizeEmail(body.email);
    if (!email) return apiError(422, "invalid_email", "The e-mail is not valid.");
    const given = body.props ?? {};
    if (!isObject(given)) return apiError(400, "invalid_body", "'props' must be a JSON object.");
    if (await findUser(db(), email)) return apiError(409, "user_exists", "A user with this e-mail already exists.");
    const plan = planProps(schema, defaultProps(schema), given);
    if (!plan.ok) return propsProblem(plan);
    try {
      // Apps only ever create common users, never administrators.
      await db().batch([
        ...createUserStatements(email, false), ...propsStatements(app.id, email, plan),
        auditStatement(actor, "user.created", email, { app: app.name, props: plan.next }),
      ]);
    } catch {
      return apiError(409, "user_exists", "A user with this e-mail already exists.");
    }
    return Response.json(view({ email, active: 1, is_admin: 0, authorized_by_environment: 0 }, plan.next, rootEmail()), { status: 201 });
  }));

  route("POST", "/api/v1/users/:email/deactivate", api("deactivate", "deactivate users", async ({ actor }, _request, params) => {
    const user = await findUser(db(), normalizeEmail(params.email) ?? "");
    if (!user) return notFound();
    if (isProtected(user, rootEmail())) return protectedUser();
    if (user.active === 1) await db().batch([...setActiveStatements(user.email, false), auditStatement(actor, "user.deactivated", user.email)]);
    return Response.json(view({ ...user, active: 0 }, {}, rootEmail()));
  }));

  route("GET", "/api/v1/users/:email", api(null, "", async ({ app, schema }, _request, params) => {
    const { user, stored } = await loadUser(db(), normalizeEmail(params.email) ?? "", app.id);
    return user ? Response.json(view(user, propsOf(schema, stored), rootEmail())) : notFound();
  }));

  route("PATCH", "/api/v1/users/:email", api("write", "write its props", async ({ app, schema, actor }, request, params) => {
    const body = await readObject(request);
    if (!body || !isObject(body.props)) return apiError(400, "invalid_body", "Send a JSON object like { \"props\": { \"key\": value } }.");
    const { user, stored } = await loadUser(db(), normalizeEmail(params.email) ?? "", app.id);
    if (!user) return notFound();
    if (user.active !== 1) return apiError(409, "user_inactive", "This user is deactivated.");
    // All or nothing: one invalid key refuses the whole request.
    const plan = planProps(schema, propsOf(schema, stored), body.props);
    if (!plan.ok) return propsProblem(plan);
    if (Object.keys(plan.changes).length > 0) {
      await db().batch([
        ...propsStatements(app.id, user.email, plan), touchStatement(user.email),
        auditStatement(actor, "user.props_changed", user.email, { app: app.name, changes: plan.changes }),
      ]);
    }
    return Response.json(view(user, plan.next, rootEmail()));
  }));

  route("DELETE", "/api/v1/users/:email", api("delete", "remove users", async ({ app, actor }, _request, params) => {
    const user = await findUser(db(), normalizeEmail(params.email) ?? "");
    if (!user) return notFound();
    if (isProtected(user, rootEmail())) return protectedUser();
    // A cap per hour, so a faulty app or a leaked credential cannot empty the directory at once.
    const bucket = `del:${app.id}`;
    if ((await hit(db(), bucket, DELETE_WINDOW)) > DELETE_LIMIT) {
      await unhit(db(), bucket, DELETE_WINDOW);
      return apiError(429, "delete_limit", `An app may remove at most ${DELETE_LIMIT} users per hour.`);
    }
    await db().batch([...deleteUserStatements(user.email), auditStatement(actor, "user.deleted", user.email)]);
    return Response.json({ email: user.email, deleted: true });
  }));

  // ---- Sign-in and tokens ----------------------------------------------------------

  // The whole sign-in for an app, in one call. It sends whatever token it has
  // (its own cookie, or the code that just arrived in the address) and where
  // the person is. The answer is who they are, or the
  // address to send them to so they sign in and come back. `next` is the one
  // field the app has to look at: where to send the person now, or null when
  // there is nothing to do; `set_cookie` comes with it when a code was traded.
  const resolve = api(null, "", async ({ app, schema, actor }, request) => {
    const body = await readObject(request);
    if (!body) return apiError(400, "invalid_body", "Send a JSON object like { \"token\": \"…\", \"return_url\": \"https://…\" }.");
    const origins = await db().query<{ origin: string }>("SELECT origin FROM app_origins WHERE app_id = ?", app.id);
    // Without return_url the person lands on the front page of the app's first site.
    const { back, refused } = returnFor(body.return_url, origins.map((row) => row.origin));
    if (refused) return apiError(422, "return_url_not_allowed", "'return_url' must be an address on one of the sites registered for this app.");
    const login = back ? loginUrl(publicOrigin() ?? new URL(request.url).origin, app.id, back) : null;

    const token = typeof body.token === "string" && /^[A-Za-z0-9_-]{20,100}$/.test(body.token) ? body.token : null;
    const found = token ? await checkSession(db(), token, app, schema, rootEmail()) : null;
    if (!found) return Response.json({ valid: false, next: login, login_url: login });
    if (!found.token) return Response.json({ valid: true, next: null, ...found });
    // A code was traded for a token: the app stores the cookie and sends the person back to the same address, without the code.
    await db().query(...auditStatement(actor, "login.app_exchanged", found.email));
    return Response.json({ valid: true, next: back, set_cookie: appCookie(found.token, found.expires_at, Date.now(), back), ...found });
  });
  route("POST", "/api/v1/sessions/resolve", resolve);
  // The first name of the route, kept so apps that already use it go on working.
  route("POST", "/api/v1/sessions/check", resolve);

  // Who holds a personal API token made for this app: what the app asks when a
  // request arrives with a token instead of a browser cookie. Apart from
  // `sessions/resolve` on purpose: an API token never works as a sign-in cookie.
  route("POST", "/api/v1/tokens/resolve", api(null, "", async ({ app, schema }, request) => {
    const body = await readObject(request);
    if (!body) return apiError(400, "invalid_body", "Send a JSON object like { \"token\": \"cht_…\" }.");
    const token = typeof body.token === "string" && TOKEN_PATTERN.test(body.token) ? body.token : null;
    const found = token ? await checkApiToken(db(), token, app, schema, rootEmail()) : null;
    return Response.json(found ? { valid: true, ...found } : { valid: false });
  }));
}
