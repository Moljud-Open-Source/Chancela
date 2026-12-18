import type { Deps } from "../deps/index.ts";
import type { Handler } from "../deps/server.ts";
import { registerAdmin } from "./admin.ts";
import { registerApi } from "./api.ts";
import { recordAudit } from "./audit.ts";
import { ownOrigin, readConfig, readPublicOrigin, readRootEmail } from "./config.ts";
import { openDb } from "./db.ts";
import { callbackUrl, finishGoogle, startGoogle } from "./google.ts";
import { isLanguage, LANGUAGE_COOKIE, pickLanguage, translator } from "./i18n.ts";
import { DEFAULT_LANGUAGE } from "./label.ts";
import { adminPage, appLoginErrorPage, loginPage, notFoundPage, profilePage } from "./pages.ts";
import { photoResponse } from "./photos.ts";
import { clientAddress, cookie, isOwnRequest, redirect, withSecurityHeaders } from "./security.ts";
import { clearSessionCookie, endSession, expiredSessionsStatement, viewerOf } from "./sessions.ts";
import { clearReturnCookie, ssoCleanupStatements, startAppLogin } from "./sso.ts";
import { cleanupStatement } from "./throttle.ts";
import { expiredTokensStatement, registerTokens } from "./tokens.ts";
import { loadAppProps } from "./users.ts";

// Chancela: the user directory of an organization. People are identified by
// e-mail; the root and the administrators run the directory. The
// organization's other systems (the apps) each have a credential, learn from
// the API whether a person administers Chancela, keep props of their own
// about each person (under a schema each app defines for itself), and can
// accept the sign-in people made here instead of having one of their own.
//
// This file only wires the routes; each subject has its own module.

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";

export default function main({ server, databases, secrets, http, cron }: Deps) {
  const db = () => openDb(databases);
  const rootEmail = () => readRootEmail(secrets);
  const publicOrigin = () => readPublicOrigin(secrets);
  /** Every answer of a route leaves with the security headers. */
  const route = (method: Method, path: string, handler: Handler) =>
    server.route(method, path, async (request, params) => withSecurityHeaders(await handler(request, params)));
  const frame = (request: Request) => {
    const language = pickLanguage(request, DEFAULT_LANGUAGE);
    const url = new URL(request.url);
    return { language, t: translator(language), path: url.pathname + url.search };
  };

  // ---- Pages ------------------------------------------------------------------

  route("GET", "/", async (request) => {
    const viewer = await viewerOf(db(), request, rootEmail());
    return redirect(!viewer ? "/login" : viewer.role === "user" ? "/me" : "/admin/");
  });

  route("GET", "/login", async (request) => {
    if (await viewerOf(db(), request, rootEmail())) return redirect("/");
    return loginPage(frame(request), readConfig(secrets), new URL(request.url).searchParams.get("error"), callbackUrl(ownOrigin(request, secrets)));
  });

  route("GET", "/me", async (request) => {
    const viewer = await viewerOf(db(), request, rootEmail());
    if (!viewer) return redirect("/login");
    const apps = await loadAppProps(db(), viewer.email);
    const [offered] = await db().query<{ offered: number }>("SELECT COUNT(*) AS offered FROM apps WHERE allow_tokens = 1");
    return profilePage(frame(request), viewer, apps, offered.offered > 0);
  });

  // The person's own photo, copied from their Google account at sign-in.
  route("GET", "/me/photo", async (request) => {
    const viewer = await viewerOf(db(), request, rootEmail());
    if (!viewer) return Response.json({ error: "signed_out" }, { status: 401 });
    return (await photoResponse(db(), viewer.email)) ?? Response.json({ error: "photo_not_found" }, { status: 404 });
  });

  for (const path of ["/admin", "/admin/"]) {
    route("GET", path, async (request) => {
      const viewer = await viewerOf(db(), request, rootEmail());
      if (!viewer) return redirect("/login");
      return viewer.role === "user" ? redirect("/me") : adminPage(frame(request), viewer);
    });
  }

  // The language selector: remembers the choice and goes back to the page.
  route("GET", "/lang/:code", (request, { code }) => {
    const back = new URL(request.url).searchParams.get("back") ?? "/";
    const safe = /^\/(?![/\\])/.test(back) ? back : "/";
    return redirect(safe, isLanguage(code) ? [cookie(LANGUAGE_COOKIE, code, 365 * 86_400, false)] : []);
  });

  // ---- Sign-in ----------------------------------------------------------------

  route("GET", "/auth/google/start", (request) => startGoogle(request, readConfig(secrets), ownOrigin(request, secrets)));
  route("GET", "/auth/google/callback", (request) => finishGoogle(request, readConfig(secrets), ownOrigin(request, secrets), db(), http));

  // Where an app sends a person to sign in; they go back to it with a one-time code.
  route("GET", "/auth/app/start", (request) =>
    startAppLogin(request, db(), rootEmail(), (error, status) => appLoginErrorPage(frame(request), error, status)));

  route("POST", "/auth/logout", async (request) => {
    if (!isOwnRequest(request, publicOrigin())) return Response.json({ error: "bad_origin" }, { status: 403 });
    const viewer = await viewerOf(db(), request, rootEmail());
    await endSession(db(), request);
    if (viewer) await recordAudit(db(), { type: "user", id: viewer.email, ip: clientAddress(request) }, "login.ended", viewer.email);
    const headers = new Headers();
    for (const cleared of [clearSessionCookie(), clearReturnCookie()]) headers.append("Set-Cookie", cleared);
    return new Response(null, { status: 204, headers });
  });

  // ---- The panel's routes and the apps' API -------------------------------------

  registerAdmin(route, db, rootEmail, publicOrigin);
  registerTokens(route, db, rootEmail, publicOrigin);
  registerApi(route, db, rootEmail, publicOrigin);
  route("*", "/api/*", () => Response.json({ error: { code: "not_found", message: "This route does not exist." } }, { status: 404 }));

  route("*", "/*", (request) => notFoundPage(frame(request)));

  // ---- Housekeeping -------------------------------------------------------------

  cron.schedule("0 3 * * *", async (time) => {
    await db().batch([expiredSessionsStatement(time.getTime()), ...ssoCleanupStatements(time.getTime()), expiredTokensStatement(time.getTime()), cleanupStatement(time.getTime())]);
  });
}
