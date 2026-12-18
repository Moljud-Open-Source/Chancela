import { AUTH_TYPE, FIRST_ROOT_EMAIL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_ORIGIN, type Config, type ConfigProblem } from "./config.ts";
import { SCOPES, type LoginError } from "./google.ts";
import { embed, escape, page } from "./html.ts";
import { TEXTS, type Language, type Translate } from "./i18n.ts";
import type { Texts } from "./i18n/en.ts";
import { label } from "./label.ts";
import type { Viewer } from "./sessions.ts";
import type { AppLoginError } from "./sso.ts";
import type { AppProps } from "./users.ts";

// The pages. Each one is server-rendered in the person's language.

type Frame = { language: Language; t: Translate; path: string };

const LOGIN_ERRORS: LoginError[] = ["config", "state", "google", "unverified", "no_access", "account_mismatch"];

const SETTING_SLUGS = { [AUTH_TYPE]: "auth_type", [GOOGLE_CLIENT_ID]: "client_id", [GOOGLE_CLIENT_SECRET]: "client_secret", [FIRST_ROOT_EMAIL]: "root_email", [PUBLIC_ORIGIN]: "public_origin" } as const;

/**
 * What the administrator needs to finish the setup, as plain selectable text:
 * the Google client to create, each setting with a problem (by name, never a
 * value) and what to do after saving. `callback` comes from the same function
 * the sign-in uses, so it is exactly what Google will receive.
 */
function setupGuide(t: Translate, problems: ConfigProblem[], callback: string): string {
  const settings = problems.map((item) => {
    const slug = SETTING_SLUGS[item.name as keyof typeof SETTING_SLUGS];
    const what = item.problem === "invalid" && (slug === "auth_type" || slug === "root_email" || slug === "public_origin") ? t(`login.config.invalid.${slug}`) : t("login.config.missing");
    return `<li><code>${escape(item.name)}</code> ${escape(what)}${slug ? `<span class="detail">${escape(t(`login.config.help.${slug}`))}</span>` : ""}</li>`;
  });
  return `<div class="notice warn setup" role="alert"><strong>${escape(t("login.config_title"))}</strong>
<h2>${escape(t("login.setup.google_title"))}</h2>
<ul>
<li>${escape(t("login.setup.google_where"))}</li>
<li>${escape(t("login.setup.redirect"))} <code class="copy">${escape(callback)}</code><span class="detail">${escape(t("login.setup.redirect_note"))}</span></li>
<li>${escape(t("login.setup.origins"))}</li>
<li>${escape(t("login.setup.scopes"))} <code>${escape(SCOPES)}</code></li>
<li>${escape(t("login.setup.testing"))}</li>
<li>${escape(t("login.setup.json"))}</li>
</ul>
<h2>${escape(t("login.setup.settings_title"))}</h2>
<p>${escape(t("login.config_intro"))}</p>
<ul>${settings.join("")}</ul>
<h2>${escape(t("login.setup.after_title"))}</h2>
<p>${escape(t("login.setup.after"))}</p></div>`;
}

/** The sign-in page. While a setting is missing it says which one, by name: never a value. */
export function loginPage(frame: Frame, config: Config, error: string | null, callback: string): Response {
  const { t } = frame;
  const brand = label(frame.language);
  const known = LOGIN_ERRORS.find((code) => code === error);
  const message = known ? `<p class="notice error" role="alert">${escape(t(`login.error.${known}`))}</p>` : "";
  const inside = config.ok
    ? `<p class="muted">${escape(t("login.intro"))}</p>
<p><a class="button primary" href="/auth/google/start">${escape(t("login.google"))}</a></p>`
    : setupGuide(t, config.problems, callback);
  return page({
    ...frame, title: t("login.title"), status: known === "no_access" ? 403 : 200,
    body: `<section class="card narrow">
<h1>${escape(brand.name)}</h1>
${brand.tagline ? `<p class="tagline">${escape(brand.tagline)}</p>` : ""}
${config.ok ? message : ""}
${inside}
</section>`,
  });
}

function shown(value: unknown): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/** Only the texts `assets/tokens.js` shows, so the profile page does not carry the whole panel's. */
function tokenTexts(language: Language): Partial<Texts> {
  return Object.fromEntries(Object.entries(TEXTS[language]).filter(([key]) => /^(tokens|error|common)\./.test(key)));
}

/**
 * The person's own profile: the photo of their Google account and, app by
 * app, the props marked as visible to them, read only; and, when some app
 * accepts them, their API tokens (`assets/tokens.js` draws that part).
 */
export function profilePage(frame: Frame, viewer: Viewer, apps: AppProps[], tokensOffered = false): Response {
  const { t } = frame;
  const { photoAt } = viewer;
  const yesNo = (value: unknown) => (typeof value === "boolean" ? t(value ? "common.yes" : "common.no") : shown(value));
  const sections = apps.flatMap((app) => {
    const rows = app.keys
      .filter((def) => def.selfVisible && def.key in app.props)
      .map((def) => `<tr><th scope="row"><code>${escape(def.key)}</code>${def.description ? `<small>${escape(def.description)}</small>` : ""}</th><td>${escape(yesNo(app.props[def.key]))}</td></tr>`);
    return rows.length ? [`<h3>${escape(app.name)}</h3><table class="plain">${rows.join("")}</table>`] : [];
  });
  return page({
    ...frame, viewer, title: t("me.title"), scripts: ["/assets/session.js", ...(tokensOffered ? ["/assets/tokens.js"] : [])],
    body: `<section class="card narrow">
<h1>${escape(t("me.title"))}</h1>
<div class="photo">
${photoAt === null
    ? `<span class="avatar" aria-hidden="true">${escape(viewer.email.slice(0, 1).toUpperCase())}</span>`
    : `<img class="avatar" src="/me/photo?v=${photoAt}" alt="${escape(t("me.photo"))}" width="96" height="96">`}
<small>${escape(t(photoAt === null ? "me.photo_none" : "me.photo_hint"))}</small>
</div>
<table class="plain">
<tr><th scope="row">${escape(t("me.email"))}</th><td>${escape(viewer.email)}</td></tr>
<tr><th scope="row">${escape(t("me.role"))}</th><td>${escape(t(`me.role.${viewer.role}`))}</td></tr>
</table>
<h2>${escape(t("me.props"))}</h2>
${sections.length ? sections.join("") : `<p class="muted">${escape(t("me.no_props"))}</p>`}
${viewer.role === "user" ? "" : `<p><a class="button" href="/admin/">${escape(t("me.open_admin"))}</a></p>`}
</section>${tokensOffered ? `
<section class="card narrow" id="tokens"><h2>${escape(t("tokens.title"))}</h2><p class="muted">${escape(t("common.loading"))}</p></section>
<script type="application/json" id="texts">${embed(tokenTexts(frame.language))}</script>
<script type="application/json" id="boot">${embed({ lang: frame.language })}</script>` : ""}`,
  });
}

/** The frame of the panel. `assets/admin.js` draws the rest, with the texts embedded here. */
export function adminPage(frame: Frame, viewer: Viewer): Response {
  const { t } = frame;
  const tabs = (["users", "apps", "audit"] as const)
    .map((tab) => `<a href="#${tab}" data-tab="${tab}">${escape(t(`nav.${tab}`))}</a>`).join("");
  return page({
    ...frame, viewer, title: t("admin.title"), scripts: ["/assets/admin.js"],
    nav: `${tabs}<a href="/me">${escape(t("nav.profile"))}</a>`,
    body: `<div id="app"><p class="muted">${escape(t("common.loading"))}</p></div>
<script type="application/json" id="texts">${embed(TEXTS[frame.language])}</script>
<script type="application/json" id="boot">${embed({ lang: frame.language, email: viewer.email, role: viewer.role })}</script>`,
  });
}

/** Why a person an app sent here to sign in could not be sent back. */
export function appLoginErrorPage(frame: Frame, error: AppLoginError, status: number): Response {
  const { t } = frame;
  return page({
    ...frame, title: t("sso.error.title"), status,
    body: `<section class="card narrow"><h1>${escape(t("sso.error.title"))}</h1><p class="notice error" role="alert">${escape(t(`sso.error.${error}`))}</p>
<p><a class="button" href="/">${escape(t("notfound.home"))}</a></p></section>`,
  });
}

export function notFoundPage(frame: Frame): Response {
  const { t } = frame;
  return page({
    ...frame, title: t("notfound.title"), status: 404,
    body: `<section class="card narrow"><h1>${escape(t("notfound.title"))}</h1><p>${escape(t("notfound.text"))}</p>
<p><a class="button" href="/">${escape(t("notfound.home"))}</a></p></section>`,
  });
}
