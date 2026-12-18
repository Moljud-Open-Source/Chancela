import type { Database } from "../deps/databases.ts";
import type { Handler } from "../deps/server.ts";
import type { AppRow } from "./apps.ts";
import { auditStatement } from "./audit.ts";
import type { Statement } from "./db.ts";
import { clientAddress, isOwnRequest, randomToken, readObject, sha256Hex } from "./security.ts";
import { viewerOf } from "./sessions.ts";
import { propsOf, type Schema } from "./schema.ts";
import { propsFromRows, rootState, standing } from "./users.ts";

// Personal API tokens. A person creates one here, in their own profile, for
// one app: it lets a script or an agent use that app as them, without a
// browser. The app receives the token and asks Chancela who holds it
// (`POST /api/v1/tokens/resolve`), exactly as it asks about a sign-in.
//
// A token works for the one app it was made for, only while that app accepts
// tokens, until it expires or its owner revokes it. Deactivating or deleting
// the person revokes all of theirs. The database keeps only the hash.

export const TOKEN_PATTERN = /^cht_[A-Za-z0-9_-]{20,100}$/;
export const MAX_TOKENS = 10; // per person, per app
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const DAY = 86_400_000;
const USED_EVERY = 60_000; // `last_used_at` is written at most once a minute

type Route = (method: "GET" | "POST" | "DELETE", path: string, handler: Handler) => void;

const fail = (status: number, error: string) => Response.json({ error }, { status });

type Holder = { id: string; email: string; expires_at: number; last_used_at: number | null; active: number; is_admin: number; authorized_by_environment: number };

/**
 * Who holds `token`, as this app sees them (whether they administer Chancela,
 * and the app's own props); or null when it opens nothing: unknown, expired,
 * made for another app, the app no longer accepts tokens, or the person is
 * deactivated. The user is looked up again every time.
 */
export async function checkApiToken(
  db: Database, token: string, app: AppRow, schema: Schema, rootEmail: string | null,
): Promise<{ email: string; expires_at: number; admin: boolean; root: boolean; props: Record<string, unknown> } | null> {
  if (app.allow_tokens !== 1) return null;
  const hash = await sha256Hex(token);
  const now = Date.now();
  const [holders, props] = await db.batch([
    [`SELECT t.id, t.email, t.expires_at, t.last_used_at, u.active, u.is_admin, u.authorized_by_environment
      FROM api_tokens t JOIN users u ON u.email = t.email WHERE t.token_hash = ? AND t.app_id = ? AND t.expires_at > ?`, hash, app.id, now],
    ["SELECT p.key, p.value FROM api_tokens t JOIN app_user_props p ON p.email = t.email AND p.app_id = t.app_id WHERE t.token_hash = ? AND t.app_id = ?", hash, app.id],
  ]);
  const holder = holders[0] as Holder | undefined;
  if (!holder) return null;
  const root = rootState(holder, rootEmail);
  if (root === "stale" || (root !== "current" && holder.active !== 1)) return null;
  if ((holder.last_used_at ?? 0) < now - USED_EVERY) await db.query("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", now, holder.id);
  return { email: holder.email, expires_at: holder.expires_at, ...standing(holder, rootEmail), props: propsOf(schema, propsFromRows(props)) };
}

export const expiredTokensStatement = (now: number): Statement => ["DELETE FROM api_tokens WHERE expires_at < ?", now];

/** The routes behind "API tokens" in the person's own profile, under /api/me/tokens. */
export function registerTokens(route: Route, db: () => Database, rootEmail: () => string | null, publicOrigin: () => string | null) {
  /** Runs `handler` for whoever is signed in. A call that changes data must come from Chancela's own pages. */
  const self = (handler: (email: string, request: Request, params: Record<string, string>) => Promise<Response>): Handler =>
    async (request, params) => {
      if (request.method !== "GET" && !isOwnRequest(request, publicOrigin())) return fail(403, "bad_origin");
      const viewer = await viewerOf(db(), request, rootEmail());
      return viewer ? handler(viewer.email, request, params) : fail(401, "signed_out");
    };

  // The person's tokens (never the token itself) and the apps that accept one.
  route("GET", "/api/me/tokens", self(async (email) => {
    const [apps, tokens] = await db().batch([
      ["SELECT id, name FROM apps WHERE allow_tokens = 1 ORDER BY name"],
      [`SELECT t.id, t.name, t.prefix, t.created_at, t.expires_at, t.last_used_at, a.name AS app
        FROM api_tokens t JOIN apps a ON a.id = t.app_id WHERE t.email = ? AND t.expires_at > ? ORDER BY t.created_at DESC`, email, Date.now()],
    ]);
    return Response.json({
      apps,
      tokens: tokens.map((row) => ({
        id: row.id, name: row.name, prefix: row.prefix, app: row.app, createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at,
      })),
    });
  }));

  // The answer carries the token in plain text: the only time it is ever shown.
  route("POST", "/api/me/tokens", self(async (email, request) => {
    const body = await readObject(request);
    if (!body) return fail(400, "invalid_body");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 60) return fail(422, "invalid_name");
    const days = body.days === undefined ? DEFAULT_DAYS : body.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS) return fail(422, "invalid_days");

    const now = Date.now();
    const [apps, held] = await db().batch([
      ["SELECT id, name FROM apps WHERE id = ? AND allow_tokens = 1", typeof body.app === "string" ? body.app : ""],
      ["SELECT COUNT(*) AS held FROM api_tokens WHERE email = ? AND app_id = ? AND expires_at > ?", email, typeof body.app === "string" ? body.app : "", now],
    ]);
    const app = apps[0] as { id: string; name: string } | undefined;
    if (!app) return fail(404, "app_not_found");
    if ((held[0].held as number) >= MAX_TOKENS) return fail(409, "too_many_tokens");

    const token = `cht_${randomToken()}`;
    const id = `tok_${randomToken().slice(0, 16)}`;
    const prefix = token.slice(0, 10);
    await db().batch([
      ["INSERT INTO api_tokens (id, token_hash, prefix, email, app_id, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        id, await sha256Hex(token), prefix, email, app.id, name, now, now + days * DAY],
      auditStatement({ type: "user", id: email, ip: clientAddress(request) }, "token.created", app.name, { name, prefix, days }),
    ]);
    return Response.json({ id, token, expiresAt: now + days * DAY }, { status: 201 });
  }));

  route("DELETE", "/api/me/tokens/:id", self(async (email, request, params) => {
    const [gone] = await db().query<{ name: string; prefix: string; app_id: string }>(
      "DELETE FROM api_tokens WHERE id = ? AND email = ? RETURNING name, prefix, app_id", params.id, email,
    );
    if (!gone) return fail(404, "token_not_found");
    const [app] = await db().query<{ name: string }>("SELECT name FROM apps WHERE id = ?", gone.app_id);
    await db().query(...auditStatement({ type: "user", id: email, ip: clientAddress(request) }, "token.revoked", app?.name ?? "", { name: gone.name, prefix: gone.prefix }));
    return Response.json({ id: params.id });
  }));
}
