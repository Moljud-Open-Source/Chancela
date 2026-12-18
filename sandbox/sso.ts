import type { Database } from "../deps/databases.ts";
import type { AppRow } from "./apps.ts";
import { auditStatement } from "./audit.ts";
import type { Statement } from "./db.ts";
import { clientAddress, cookie, randomToken, readCookie, redirect, sha256Hex } from "./security.ts";
import { sessionHashOf, viewerOf } from "./sessions.ts";
import { hit, KEY_WINDOW, SSO_LIMIT } from "./throttle.ts";
import { propsOf, type Schema } from "./schema.ts";
import { propsFromRows, rootState, standing } from "./users.ts";

// Sign-in for the other apps of the organization. Someone who signed in to
// Chancela is also signed in to them: the app sends the person to Chancela,
// which sends them back with a one-time code that the app trades for a token
// of its own, valid for that app alone.
//
// The token hangs from the person's session here: when it ends (sign-out,
// expiry, the user deactivated or deleted) it stops being accepted at once.
// The app does everything with one call to `sessions/resolve`.
//
// Earlier versions also set a cookie for the parent domain the apps had in
// common with Chancela. It was removed: any site under that domain could
// plant one and sign a visitor in as someone else, and the redirect gives the
// same result (someone already signed in here comes straight back).

/** The cookie an app keeps its own token in. Chancela never reads it; it only writes the `Set-Cookie` line for the app. */
export const APP_COOKIE = "chancela_app_session";
const RETURN_COOKIE = "__Host-chancela_return";
/** The query parameter that carries the one-time code back to the app. */
export const CODE_PARAM = "chancela_code";
const CODE_SECONDS = 60;
export const MAX_ORIGINS = 10;
const START_PATH = "/auth/app/start";

// ---- Plain rules --------------------------------------------------------------

const isLocal = (url: URL) => url.hostname === "localhost" || url.hostname === "127.0.0.1";

function parseUrl(value: unknown, maxLength: number): URL | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  return url.protocol === "https:" || (url.protocol === "http:" && isLocal(url)) ? url : null;
}

/** The site an app runs on, as stored (`https://app.example.org`), or null if it is not one. Plain http only on the developer's own machine. */
export function parseOrigin(value: unknown): string | null {
  return parseUrl(typeof value === "string" ? value.trim() : value, 200)?.origin ?? null;
}

/**
 * Where to send the person back, if it is on one of the app's own sites;
 * otherwise null. A code from an earlier sign-in is taken out, so the app can
 * simply pass the address it is at.
 */
export function allowedReturn(value: unknown, origins: string[]): string | null {
  const url = parseUrl(value, 1000);
  if (!url || !origins.includes(url.origin)) return null;
  url.searchParams.delete(CODE_PARAM);
  url.hash = "";
  return url.href;
}

/**
 * Where a person goes back when the app named no address: the front page of
 * the app's first site (alphabetically, so it never changes by chance). Null
 * when the app has no site.
 */
export function defaultReturn(origins: string[]): string | null {
  const first = [...origins].sort()[0];
  return first ? `${first}/` : null;
}

/**
 * `return_url` as the app sent it, or the default when it sent none:
 * `{ back }` to use, or `{ refused: true }` for an address outside the app's
 * sites. With no address and no site, `back` is null.
 */
export function returnFor(value: unknown, origins: string[]): { back: string | null; refused: boolean } {
  if (value === undefined || value === null || value === "") return { back: defaultReturn(origins), refused: false };
  const back = allowedReturn(value, origins);
  return { back, refused: back === null };
}

/** The address an app sends a signed-out person to. Nothing is stored for it. */
export function loginUrl(ownOrigin: string, appId: string, returnUrl: string): string {
  return `${ownOrigin}${START_PATH}?${new URLSearchParams({ app: appId, return: returnUrl })}`;
}

/**
 * The `Set-Cookie` line for the token issued to an app, ready to send as it
 * is: it lasts as long as the session. `Secure` is left out only for the
 * developer's own machine (`http://localhost`), where browsers would drop it.
 */
export function appCookie(token: string, expiresAt: number, now: number, site: string | null): string {
  const maxAge = Math.max(1, Math.floor((expiresAt - now) / 1000));
  const secure = !site || site.startsWith("https:");
  return `${APP_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

// ---- Coming back after signing in ----------------------------------------------

export const clearReturnCookie = () => cookie(RETURN_COOKIE, "", 0);

/**
 * Where a sign-in that began at an app continues: always the app sign-in
 * route of Chancela itself, which checks everything again. Anything else in
 * the cookie is ignored, so it can never send a person elsewhere.
 */
export function returnPath(request: Request): string | null {
  let path: string;
  try {
    path = decodeURIComponent(readCookie(request, RETURN_COOKIE) ?? "");
  } catch {
    return null;
  }
  return path.startsWith(`${START_PATH}?`) && path.length <= 2000 ? path : null;
}

export type AppLoginError = "unknown_app" | "bad_return" | "too_many";

/**
 * `GET /auth/app/start?app=…&return=…`: where an app sends a person to sign
 * in. A request that names no registered app, or a return address outside the
 * app's own sites, gets an error page and is never redirected. Without
 * `return`, the person goes to the front page of the app's first site.
 */
export async function startAppLogin(
  request: Request, db: Database, rootEmail: string | null, errorPage: (error: AppLoginError, status: number) => Response,
): Promise<Response> {
  const url = new URL(request.url);
  const [apps, origins] = await db.batch([
    ["SELECT id, name FROM apps WHERE id = ?", url.searchParams.get("app") ?? ""],
    ["SELECT origin FROM app_origins WHERE app_id = ?", url.searchParams.get("app") ?? ""],
  ]);
  const app = apps[0] as { id: string; name: string } | undefined;
  if (!app) return errorPage("unknown_app", 400);
  const { back } = returnFor(url.searchParams.get("return"), origins.map((row) => row.origin as string));
  if (!back) return errorPage("bad_return", 400);

  const viewer = await viewerOf(db, request, rootEmail);
  const sessionHash = await sessionHashOf(request);
  if (!viewer || !sessionHash) {
    return redirect("/auth/google/start?return=1", [cookie(RETURN_COOKIE, encodeURIComponent(url.pathname + url.search), 600)]);
  }
  if ((await hit(db, `sso:${viewer.email}`, KEY_WINDOW)) > SSO_LIMIT) return errorPage("too_many", 429);

  const code = randomToken();
  await db.batch([
    ["INSERT INTO login_codes (code_hash, session_hash, app_id, expires_at) VALUES (?, ?, ?, ?)", await sha256Hex(code), sessionHash, app.id, Date.now() + CODE_SECONDS * 1000],
    auditStatement({ type: "user", id: viewer.email, ip: clientAddress(request) }, "login.app_code", app.name, { origin: new URL(back).origin }),
  ]);
  const target = new URL(back);
  target.searchParams.set(CODE_PARAM, code);
  return redirect(target.href, [clearReturnCookie()]);
}

// ---- What the apps ask ----------------------------------------------------------

export type Checked = { email: string; expires_at: number; admin: boolean; root: boolean; props: Record<string, unknown>; token?: string };

type Holder = { email: string; expires_at: number; active: number; is_admin: number; authorized_by_environment: number };

const HOLDER = "s.email, s.expires_at, u.active, u.is_admin, u.authorized_by_environment";

/**
 * Who holds `token`, as this app sees them (whether they administer Chancela,
 * and the app's own props); or null when it opens nothing. `token` is either
 * a session token issued to this app or a one-time code, which is used up
 * here and answered with a new token in `token` for the app to keep. The user
 * is looked up again every time, as for Chancela's own panel.
 */
export async function checkSession(
  db: Database, token: string, app: AppRow, schema: Schema, rootEmail: string | null,
): Promise<Checked | null> {
  const hash = await sha256Hex(token);
  const now = Date.now();
  const answer = (holder: Holder | undefined, stored: unknown[], issued?: string): Checked | null => {
    if (!holder) return null;
    const root = rootState(holder, rootEmail);
    if (root === "stale" || (root !== "current" && holder.active !== 1)) return null;
    return { email: holder.email, expires_at: holder.expires_at, ...standing(holder, rootEmail), props: propsOf(schema, propsFromRows(stored)), ...(issued ? { token: issued } : {}) };
  };

  const [holders, props] = await db.batch([
    [`SELECT ${HOLDER} FROM session_tokens t JOIN sessions s ON s.token_hash = t.session_hash JOIN users u ON u.email = s.email
      WHERE t.token_hash = ? AND s.expires_at > ? AND t.app_id = ?`, hash, now, app.id],
    [`SELECT p.key, p.value FROM session_tokens t JOIN sessions s ON s.token_hash = t.session_hash JOIN app_user_props p ON p.email = s.email
      WHERE t.token_hash = ? AND p.app_id = ?`, hash, app.id],
  ]);
  if (holders.length > 0) return answer(holders[0] as Holder, props);

  // Not a session token: maybe a code. Deleting it is what makes it work only once.
  const [code] = await db.query<{ session_hash: string }>(
    "DELETE FROM login_codes WHERE code_hash = ? AND app_id = ? AND expires_at > ? RETURNING session_hash", hash, app.id, now,
  );
  if (!code) return null;
  const issued = randomToken();
  const [found, theirs] = await db.batch([
    [`SELECT ${HOLDER} FROM sessions s JOIN users u ON u.email = s.email WHERE s.token_hash = ? AND s.expires_at > ?`, code.session_hash, now],
    ["SELECT p.key, p.value FROM sessions s JOIN app_user_props p ON p.email = s.email WHERE s.token_hash = ? AND p.app_id = ?", code.session_hash, app.id],
    ["INSERT INTO session_tokens (token_hash, session_hash, app_id, created_at) VALUES (?, ?, ?, ?)", await sha256Hex(issued), code.session_hash, app.id, now],
  ]);
  return answer(found[0] as Holder | undefined, theirs, issued);
}

/** Removes codes nobody can use any more and tokens whose session or app is gone. Run it after the expired sessions are removed. */
export function ssoCleanupStatements(now: number): Statement[] {
  return [
    ["DELETE FROM login_codes WHERE expires_at < ?", now],
    ["DELETE FROM session_tokens WHERE session_hash NOT IN (SELECT token_hash FROM sessions) OR app_id NOT IN (SELECT id FROM apps)"],
  ];
}
