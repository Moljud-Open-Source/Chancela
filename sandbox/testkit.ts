import { DatabaseSync } from "node:sqlite";
import type { Database, Databases, SqlParam } from "../deps/databases.ts";
import type { App, Tests } from "../deps/testing.ts";
import { openDb } from "./db.ts";

// Shared by the test files: made-up settings, a simulated Google, and short
// ways to sign in and to call the panel and the apps' API.

export const ROOT = "root@example.org";
export const CLIENT_ID = "test-client-id";
export const SECRETS = {
  CHANCELA_INTERNAL_AUTH_TYPE: "google",
  CHANCELA_GOOGLE_CLIENT_ID: CLIENT_ID,
  CHANCELA_GOOGLE_CLIENT_SECRET: "test-client-secret",
  CHANCELA_FIRST_ROOT_EMAIL: ROOT,
};

/**
 * The simulated Google: a test sets the claims the next sign-in will receive
 * and, in `photo`, what its picture server answers (null: it fails).
 */
export type Google = { claims: Record<string, unknown>; fail: boolean; calls: Request[]; photo: Uint8Array | null; photoCalls: string[] };

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A test whose app has the four settings and whose calls to Google are answered here. */
export function scenario({ test }: Tests, name: string, run: (app: App, google: Google) => Promise<void>, secrets: Record<string, string> = SECRETS) {
  const google: Google = { claims: {}, fail: false, calls: [], photo: null, photoCalls: [] };
  test(name, {
    secrets,
    http: (request) => {
      if (new URL(request.url).hostname.endsWith(".googleusercontent.com")) {
        google.photoCalls.push(request.url);
        return google.photo ? new Response(google.photo) : new Response("gone", { status: 404 });
      }
      google.calls.push(request);
      if (google.fail) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ id_token: `${encode({ alg: "RS256" })}.${encode(google.claims)}.signature` });
    },
  }, (app) => run(app, google));
}

const cookieOf = (response: Response, name: string) =>
  response.headers.getSetCookie().map((line) => line.split(";")[0]).find((pair) => pair.startsWith(`${name}=`) && pair.length > name.length + 1) ?? null;

/** `setCookies` are the raw lines of the last answer. */
export type SignIn = { cookie: string | null; location: string | null; setCookies: string[] };

/**
 * Goes through both steps of the Google sign-in as `email`. `cookie` is the
 * session, or null if refused. `carried` are cookies the browser already has
 * (the way back to an app, for one).
 */
export async function signIn(app: App, google: Google, email: string, claims: Record<string, unknown> = {}, carried = ""): Promise<SignIn> {
  const start = await app.fetch(`/auth/google/start${carried ? "?return=1" : ""}`);
  const authorize = new URL(start.headers.get("Location") ?? "http://missing");
  const oauth = cookieOf(start, "__Host-chancela_oauth") ?? "";
  google.claims = {
    iss: "https://accounts.google.com", aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 300,
    nonce: authorize.searchParams.get("nonce"), sub: `sub-of-${email}`, email, email_verified: true, ...claims,
  };
  const state = "state" in claims ? String(claims.state) : authorize.searchParams.get("state");
  const end = await app.fetch(`/auth/google/callback?code=test-code&state=${state}`, { headers: { Cookie: [oauth, carried].filter(Boolean).join("; ") } });
  return {
    cookie: cookieOf(end, "__Host-chancela_session"), location: end.headers.get("Location"), setCookies: end.headers.getSetCookie(),
  };
}

/** The address the tests reach the app at (as the app itself sees it). */
export async function ownOrigin(app: App): Promise<string> {
  const start = await app.fetch("/auth/google/start");
  return new URL(new URL(start.headers.get("Location") ?? "http://missing").searchParams.get("redirect_uri") ?? "http://missing").origin;
}

/**
 * An app sends a person to sign in. `cookie` is the person's session here, if
 * any. `code` is what goes back to the app; `carry` is the cookie that
 * remembers the way back while they sign in.
 */
export async function appLogin(app: App, cookie: string | null, appId: string, returnUrl: string) {
  const response = await app.fetch(`/auth/app/start?${new URLSearchParams({ app: appId, return: returnUrl })}`, { headers: cookie ? { Cookie: cookie } : {} });
  const location = response.headers.get("Location");
  const back = location?.startsWith("http") ? new URL(location) : null;
  return { status: response.status, location, code: back?.searchParams.get("chancela_code") ?? null, carry: cookieOf(response, "__Host-chancela_return") };
}

export type Answer = { status: number; body: any };

/** A call as the panel makes it: with the session cookie and the header the server asks for. */
export async function panel(app: App, cookie: string | null, method: string, path: string, body?: unknown): Promise<Answer> {
  const response = await app.fetch(path, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), "X-Chancela-Request": "1", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** A call as an app makes it: with its credential. */
export async function api(app: App, credential: string, method: string, path: string, body?: unknown, address = "203.0.113.7"): Promise<Answer> {
  const response = await app.fetch(`/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${credential}`, "CF-Connecting-IP": address, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** Signs in as the root and returns its session cookie. */
export async function rootSession(app: App, google: Google): Promise<string> {
  const { cookie } = await signIn(app, google, ROOT);
  if (!cookie) throw new Error("the root could not sign in");
  return cookie;
}

/**
 * The schema most tests give an app, as the app itself sends it: `role`
 * (required, with a default, visible to the person) and two optional keys.
 */
export const BASIC_SCHEMA = {
  type: "object",
  properties: {
    role: { type: "string", enum: ["user", "administrator"], default: "user", "x-chancela-selfVisible": true },
    usertype: { type: "string" },
    plan: { type: "string" },
  },
  required: ["role"],
};

/** The app defines its own schema, with its credential. */
export async function defineSchema(app: App, credential: string, doc: unknown = BASIC_SCHEMA): Promise<Answer> {
  const sent = await api(app, credential, "PUT", "/schema", doc);
  if (sent.status !== 200) throw new Error(`could not define the schema: ${JSON.stringify(sent.body)}`);
  return sent;
}

/** Creates an app with these powers and sites and, when given, the schema it defines for itself; returns its id and credential. */
export async function makeApp(app: App, cookie: string, name: string, schema: unknown = null, powers: Record<string, boolean> = {}, origins: string[] = []) {
  const created = await panel(app, cookie, "POST", "/api/admin/apps", { name });
  if (created.status !== 201) throw new Error(`could not create the app: ${JSON.stringify(created.body)}`);
  const changed = await panel(app, cookie, "PATCH", `/api/admin/apps/${created.body.id}`, { powers, origins });
  if (changed.status !== 200) throw new Error(`could not set the powers: ${JSON.stringify(changed.body)}`);
  if (schema !== null) await defineSchema(app, created.body.credential, schema);
  return created.body as { id: string; credential: string };
}

/** Chancela's database in memory, to follow one function on its own. */
export function memoryDb(): Database {
  const sqlite = new DatabaseSync(":memory:");
  const run = (sql: string, params: SqlParam[]) =>
    sqlite.prepare(sql).all(...params.map((value) => (typeof value === "boolean" ? Number(value) : value))) as Record<string, never>[];
  const db: Database = {
    query: async (sql: string, ...params: SqlParam[]) => run(sql, params) as never,
    batch: async (statements) => statements.map(([sql, ...params]) => run(sql, params)),
    destroy: async () => {},
  };
  const databases: Databases = { open: (_id, migrations) => { for (const migration of migrations) sqlite.exec(migration); return db; } };
  return openDb(databases);
}
