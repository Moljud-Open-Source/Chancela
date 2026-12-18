import type { Database } from "../deps/databases.ts";
import type { Http } from "../deps/http.ts";
import { auditStatement, recordAudit, type Actor } from "./audit.ts";
import type { Config } from "./config.ts";
import type { Statement } from "./db.ts";
import { base64Url, clientAddress, cookie, normalizeEmail, randomToken, readCookie, redirect, sha256 } from "./security.ts";
import { googlePhotoStatements } from "./photos.ts";
import { newSession } from "./sessions.ts";
import { clearReturnCookie, returnPath } from "./sso.ts";
import { rootState, USER_COLUMNS, type UserRow } from "./users.ts";

// Sign-in with Google: the authorization code flow with `state`, `nonce` and
// PKCE. The three are kept in a short-lived cookie between the two steps.

const OAUTH_COOKIE = "__Host-chancela_oauth";
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
/** The scopes asked of Google: who the person is and, with `profile`, the photo of their account. */
export const SCOPES = "openid email profile";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

/** Why a sign-in was refused. The login page shows a message for each. */
export type LoginError = "config" | "state" | "google" | "unverified" | "no_access" | "account_mismatch";

/** The redirect URI sent to Google, for Chancela's own address (see `ownOrigin`). The setup instructions on the login page show this same value. */
export const callbackUrl = (origin: string) => `${origin}/auth/google/callback`;
const failed = (error: LoginError) => redirect(`/login?error=${error}`, [cookie(OAUTH_COOKIE, "", 0)]);

export async function startGoogle(request: Request, config: Config, origin: string): Promise<Response> {
  if (!config.ok) return failed("config");
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: callbackUrl(origin),
    response_type: "code",
    scope: SCOPES,
    state,
    nonce,
    code_challenge: base64Url(await sha256(verifier)),
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  // Only a sign-in that an app began (`?return=1`) keeps the way back to it.
  const fromApp = new URL(request.url).searchParams.get("return") === "1";
  return redirect(url.href, [cookie(OAUTH_COOKIE, `${state}.${nonce}.${verifier}`, 600), ...(fromApp ? [] : [clearReturnCookie()])]);
}

type Claims = { iss?: unknown; aud?: unknown; exp?: unknown; nonce?: unknown; sub?: unknown; email?: unknown; email_verified?: unknown; picture?: unknown };

/** The claims inside an ID token. Its signature is not checked here: see `finishGoogle`. */
function readClaims(idToken: unknown): Claims | null {
  if (typeof idToken !== "string") return null;
  const payload = idToken.split(".")[1];
  if (!payload) return null;
  try {
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    return typeof claims === "object" && claims !== null ? (claims as Claims) : null;
  } catch {
    return null;
  }
}

export async function finishGoogle(request: Request, config: Config, origin: string, db: Database, http: Http): Promise<Response> {
  if (!config.ok) return failed("config");
  const ip = clientAddress(request);
  const refuse = async (error: LoginError, who = "") => {
    await recordAudit(db, { type: who ? "user" : "system", id: who || "chancela", ip }, "login.refused", who, { reason: error });
    return failed(error);
  };

  const query = new URL(request.url).searchParams;
  const [state, nonce, verifier] = (readCookie(request, OAUTH_COOKIE) ?? "").split(".");
  const code = query.get("code");
  if (!state || !nonce || !verifier || !code || query.get("state") !== state) return refuse("state");

  // The ID token comes straight from Google over HTTPS, in answer to a request
  // that carries our client secret. That direct channel is what vouches for
  // it, so its signature is not verified again (OpenID Connect Core 3.1.3.7).
  const answer = await http.fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, client_id: config.clientId, client_secret: config.clientSecret,
      redirect_uri: callbackUrl(origin), code_verifier: verifier,
    }).toString(),
  }).catch(() => null);
  if (!answer || !answer.ok) return refuse("google");
  const claims = readClaims(((await answer.json().catch(() => null)) as { id_token?: unknown } | null)?.id_token);
  if (
    !claims || typeof claims.iss !== "string" || !ISSUERS.includes(claims.iss) || claims.aud !== config.clientId ||
    typeof claims.exp !== "number" || claims.exp * 1000 < Date.now() || claims.nonce !== nonce ||
    typeof claims.sub !== "string" || claims.sub === ""
  ) return refuse("google");

  const email = normalizeEmail(claims.email);
  if (!email) return refuse("google");
  if (claims.email_verified !== true) return refuse("unverified", email);

  const [users, flagged] = await db.batch([
    [`SELECT ${USER_COLUMNS} FROM users WHERE email = ?`, email],
    ["SELECT email FROM users WHERE authorized_by_environment = 1 AND email <> ?", config.rootEmail],
  ]);
  const user = users[0] as UserRow | undefined;
  const actor: Actor = { type: "user", id: email, ip };
  const now = Date.now();
  const statements: Statement[] = [];

  if (email === config.rootEmail) {
    // The root needs no registration: the variable is its authorization. Its
    // Google account is not pinned either, or a changed account could lock
    // everybody out with no administrator left to release it.
    if (!user) {
      statements.push(["INSERT INTO users (email, authorized_by_environment, google_sub, created_at, updated_at) VALUES (?, 1, ?, ?, ?)", email, claims.sub, now, now]);
    } else {
      statements.push(["UPDATE users SET authorized_by_environment = 1, active = 1, google_sub = ?, updated_at = ? WHERE email = ?", claims.sub, now, email]);
    }
    if (!user || user.authorized_by_environment !== 1) {
      const previous = flagged.map((row) => row.email as string);
      statements.push(auditStatement({ type: "system", id: "chancela", ip }, "root.changed", email, { previous }));
    }
  } else {
    if (!user || user.active !== 1 || rootState(user, config.rootEmail) === "stale") return refuse("no_access", email);
    // The e-mail is tied to the Google account that first used it. The same
    // e-mail arriving from another account (a reused address) is refused
    // until an administrator releases it.
    if (user.google_sub !== null && user.google_sub !== claims.sub) return refuse("account_mismatch", email);
    if (user.google_sub === null) statements.push(["UPDATE users SET google_sub = ? WHERE email = ?", claims.sub, email]);
  }

  // Runs after the statements above, which create the root's row on its first sign-in.
  statements.push(...await googlePhotoStatements(http, email, claims.picture));

  const session = await newSession(email);
  const cookies = [session.setCookie, cookie(OAUTH_COOKIE, "", 0), clearReturnCookie()];
  statements.push(session.statement);

  await db.batch([...statements, auditStatement(actor, "login.accepted", email)]);
  // A sign-in that began at an app goes on to it; any other goes to the start.
  return redirect(returnPath(request) ?? "/", cookies);
}
