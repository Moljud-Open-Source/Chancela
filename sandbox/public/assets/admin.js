// The administrator's panel. Plain JavaScript, no dependencies. Every text
// comes from the server already in the person's language (the "texts" block),
// and every change goes through /api/admin/ with the header the server asks for.

const TEXTS = JSON.parse(document.getElementById("texts").textContent);
const BOOT = JSON.parse(document.getElementById("boot").textContent);
const root = document.getElementById("app");

function t(key, vars = {}) {
  let text = TEXTS[key] ?? key;
  for (const [name, value] of Object.entries(vars)) text = text.replaceAll(`{${name}}`, String(value));
  return text;
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "class") el.className = value;
    else if (name in el) el[name] = value;
    else el.setAttribute(name, value);
  }
  for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { "X-Chancela-Request": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 401) {
    location.href = "/login";
    return { ok: false, data: { error: "signed_out" } };
  }
  return { ok: response.ok, data: await response.json().catch(() => ({ error: "unexpected" })) };
}

/** The message for a refused call, in the person's language. */
function problem(data) {
  let text = t(`error.${data.error}`);
  if (text === `error.${data.error}`) text = `${t("error.unexpected")} (${data.error})`;
  if (data.app) text += ` — ${data.app}`;
  if (data.key) text += ` — ${data.key}`;
  if (data.keyword) text += ` (${data.keyword})`;
  if (data.problem) text += ` (${t(`error.value.${data.problem}`)})`;
  return text;
}

const dates = new Intl.DateTimeFormat(BOOT.lang, { dateStyle: "short", timeStyle: "medium" });
const when = (ms) => (ms ? dates.format(new Date(ms)) : "—");
const notice = (text, kind = "error") => h("p", { class: `notice ${kind}`, role: "alert" }, text);
const badge = (text, kind = "") => h("span", { class: `badge ${kind}` }, text);
const button = (text, onclick, kind = "") => h("button", { type: "button", class: kind, onclick }, text);
const field = (label, input, hint) => h("label", { class: "field" }, h("span", { class: "label" }, label), input, hint ? h("small", {}, hint) : null);
const check = (label, input, hint) => h("label", { class: "check" }, input, h("span", {}, label, hint ? h("small", {}, hint) : null));

const TABS = { users: showUsers, apps: showApps, audit: showAudit };

function show() {
  const tab = TABS[location.hash.slice(1)] ? location.hash.slice(1) : "users";
  for (const link of document.querySelectorAll("[data-tab]")) link.classList.toggle("current", link.dataset.tab === tab);
  root.replaceChildren(h("p", { class: "muted" }, t("common.loading")));
  TABS[tab]().catch((error) => root.replaceChildren(notice(`${t("error.unexpected")} (${error.message})`)));
}
window.addEventListener("hashchange", show);
document.getElementById("logout")?.addEventListener("click", async () => {
  await call("POST", "/auth/logout");
  location.href = "/login";
});

// ---- Props form, generated from the schema ----------------------------------

/** Builds the inputs for the props and returns how to read them back. */
function propsForm(keys, props, isNew) {
  const readers = [];
  const rows = keys.map((def) => {
    const value = props[def.key];
    let input;
    let read;
    if (def.type === "boolean") {
      input = h("select", {}, def.required ? null : h("option", { value: "" }, "—"), h("option", { value: "true" }, t("common.yes")), h("option", { value: "false" }, t("common.no")));
      input.value = value === undefined ? (def.required ? "false" : "") : String(value);
      read = () => (input.value === "" ? null : input.value === "true");
    } else if (def.type === "string[]" && def.allowed) {
      const boxes = def.allowed.map((option) => h("input", { type: "checkbox", value: option, checked: (value ?? []).includes(option) }));
      input = h("div", { class: "options" }, boxes.map((box) => h("label", { class: "check" }, box, box.value)));
      read = () => { const chosen = boxes.filter((box) => box.checked).map((box) => box.value); return chosen.length || def.required ? chosen : null; };
    } else if (def.type === "string[]") {
      input = h("textarea", { rows: 3, value: (value ?? []).join("\n"), placeholder: t("props.one_per_line") });
      read = () => { const lines = input.value.split("\n").map((line) => line.trim()).filter(Boolean); return lines.length || def.required ? lines : null; };
    } else if (def.allowed) {
      input = h("select", {}, def.required && value !== undefined ? null : h("option", { value: "" }, "—"), def.allowed.map((option) => h("option", { value: option }, option)));
      input.value = value ?? "";
      read = () => (input.value === "" ? null : input.value);
    } else if (def.type === "string") {
      input = h("input", { type: "text", value: value ?? "", maxLength: def.maxLength ?? 4000 });
      read = () => (input.value === "" ? null : input.value);
    } else {
      input = h("input", { type: "number", step: def.type === "integer" ? "1" : "any", value: value ?? "" });
      read = () => (input.value.trim() === "" ? null : Number(input.value));
    }
    readers.push([def.key, read]);
    const title = [h("code", {}, def.key), " ", badge(def.type), def.required ? badge(t("schema.required"), "warn") : null];
    return field(title, input, def.description);
  });
  return {
    element: h("div", { class: "props" }, rows),
    read() {
      const out = {};
      for (const [key, read] of readers) {
        const value = read();
        // A new user simply leaves empty keys out; an existing one has them removed.
        if (value !== null || !isNew) out[key] = value;
      }
      return out;
    },
  };
}

// ---- Users ------------------------------------------------------------------

async function showUsers() {
  const search = h("input", { type: "search", placeholder: t("users.search"), "aria-label": t("users.search") });
  const body = h("tbody");
  const more = button(t("common.more"), () => load(false));
  let next = null;

  async function load(reset) {
    const { ok, data } = await call("GET", `/api/admin/users?q=${encodeURIComponent(search.value)}&after=${encodeURIComponent(reset ? "" : next ?? "")}`);
    if (!ok) return root.prepend(notice(problem(data)));
    if (reset) body.replaceChildren();
    for (const user of data.users) {
      body.append(h("tr", {},
        h("td", {}, user.email),
        h("td", {},
          user.root === "current" ? badge(t("users.root"), "strong") : null,
          user.root === "stale" ? badge(t("users.root_stale"), "danger") : null,
          user.isAdmin ? badge(t("users.admin"), "strong") : null,
          user.active ? null : badge(t("users.inactive"), "warn")),
        h("td", { class: "actions" }, button(t("common.edit"), () => editUser(user.email)))));
    }
    if (!body.children.length) body.append(h("tr", {}, h("td", { colSpan: 3, class: "muted" }, t("users.none"))));
    next = data.next;
    more.hidden = !next;
  }

  let timer;
  search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => load(true), 250); });
  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, t("nav.users")), search, button(t("users.new"), () => editUser(null), "primary")),
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, t("users.email")), h("th", {}, t("users.status")), h("th", {}))), body),
    more);
  await load(true);
}

async function editUser(email) {
  const isNew = email === null;
  const found = isNew
    ? await call("GET", "/api/admin/apps").then((apps) => ({ ok: apps.ok, data: apps.ok ? { apps: apps.data.apps.filter((app) => app.schema.length).map((app) => ({ id: app.id, name: app.name, keys: app.schema, props: {} })) } : apps.data }))
    : await call("GET", `/api/admin/users/${encodeURIComponent(email)}`);
  if (!found.ok) return root.replaceChildren(notice(problem(found.data)), button(t("common.back"), show));
  const user = found.data;
  const path = `/api/admin/users/${encodeURIComponent(email ?? "")}`;
  const message = h("div");
  const say = (result) => (result.ok ? show() : message.replaceChildren(notice(problem(result.data))));
  const emailInput = h("input", { type: "email", required: true, autocomplete: "off" });
  const adminInput = h("input", { type: "checkbox" });
  // The props, app by app: each app's keys come from its own schema, and its values concern it alone.
  const forms = user.apps.map((app) => {
    // A new user starts at every default; the form shows them filled in.
    const props = isNew ? Object.fromEntries(app.keys.filter((def) => def.default !== null).map((def) => [def.key, def.default])) : app.props;
    return { app, form: propsForm(app.keys, props, isNew) };
  });
  const readProps = () => Object.fromEntries(forms.map(({ app, form }) => [app.id, form.read()]));

  const save = async (event) => {
    event.preventDefault();
    say(isNew
      ? await call("POST", "/api/admin/users", { email: emailInput.value, isAdmin: adminInput.checked, props: readProps() })
      : await call("PATCH", path, { props: readProps() }));
  };
  const change = (body, question) => async () => { if (!question || confirm(question)) say(await call("PATCH", path, body)); };
  const remove = async () => {
    // Deleting is final, so the person types the e-mail to confirm.
    if (prompt(t("users.delete_confirm", { email })) === email) say(await call("DELETE", path));
  };

  const photo = isNew || !user.photoAt ? null : h("section", { class: "card" },
    h("h3", {}, t("users.photo")),
    h("div", { class: "photo" },
      h("img", { class: "avatar", src: `${path}/photo?v=${user.photoAt}`, alt: t("users.photo"), width: 96, height: 96 }),
      h("small", {}, t("users.photo_hint"))));

  const self = email === BOOT.email;
  const actions = isNew ? null : h("section", { class: "card" },
    h("h3", {}, t("users.actions")),
    user.root === "current" ? h("p", { class: "muted" }, t("users.root_note")) : null,
    user.root === "stale" ? h("p", { class: "notice warn" }, t("users.root_stale_note")) : null,
    self ? h("p", { class: "muted" }, t("users.self_note")) : null,
    h("div", { class: "buttons" },
      user.root === "stale" ? button(t("users.convert_root"), change({ convertRoot: true }, t("users.convert_root_confirm"))) : null,
      !user.root && !self ? button(user.isAdmin ? t("users.demote") : t("users.promote"), change({ isAdmin: !user.isAdmin }, user.isAdmin ? null : t("users.promote_confirm", { email }))) : null,
      !user.root && !self ? button(user.active ? t("users.deactivate") : t("users.reactivate"), change({ active: !user.active })) : null,
      user.googleLinked && user.root !== "current" ? button(t("users.unlink_google"), change({ unlinkGoogle: true }, t("users.unlink_google_confirm"))) : null,
      user.root !== "current" && !self ? button(t("users.delete"), remove, "danger") : null));

  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, isNew ? t("users.new") : email), button(t("common.back"), show)),
    message,
    h("form", { class: "card", onsubmit: save },
      isNew ? [field(t("users.email"), emailInput), check(t("users.is_admin"), adminInput, t("users.is_admin_hint"))] : h("p", { class: "muted" }, t("users.created_at", { date: when(user.createdAt) })),
      h("h3", {}, t("users.props")),
      h("p", { class: "muted" }, t("users.props_hint")),
      forms.length ? forms.map(({ app, form }) => h("section", { class: "app-props" }, h("h4", {}, app.name), form.element)) : h("p", { class: "muted" }, t("props.no_apps")),
      h("div", { class: "buttons" }, h("button", { type: "submit", class: "primary" }, t("common.save")))),
    photo,
    actions);
}

// ---- Apps -------------------------------------------------------------------

const POWERS = ["list", "create", "deactivate", "write", "delete"];

/** Shows a credential the only time it exists in plain text. */
function reveal(credential) {
  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, t("apps.credential"))),
    h("div", { class: "card" },
      notice(t("apps.credential_once"), "warn"),
      h("pre", { class: "secret" }, credential),
      h("div", { class: "buttons" },
        button(t("apps.copy"), () => navigator.clipboard?.writeText(credential)),
        button(t("apps.credential_saved"), show, "primary"))));
}

async function showApps() {
  const { ok, data } = await call("GET", "/api/admin/apps");
  if (!ok) return root.replaceChildren(notice(problem(data)));
  const name = h("input", { type: "text", required: true, maxLength: 60, placeholder: t("apps.name") , "aria-label": t("apps.name") });
  const message = h("div");
  const create = async (event) => {
    event.preventDefault();
    const result = await call("POST", "/api/admin/apps", { name: name.value });
    result.ok ? reveal(result.data.credential) : message.replaceChildren(notice(problem(result.data)));
  };
  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, t("nav.apps")), h("form", { class: "inline", onsubmit: create }, name, h("button", { type: "submit", class: "primary" }, t("apps.new")))),
    message,
    h("p", { class: "muted" }, t("apps.intro")),
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, t("apps.name")), h("th", {}, t("apps.credential")), h("th", {}, t("apps.powers")), h("th", {}))),
      h("tbody", {}, data.apps.length ? data.apps.map((app) => h("tr", {},
        h("td", {}, app.name),
        h("td", {}, app.hasCredential ? h("code", {}, `${app.keyPrefix}…`) : badge(t("apps.no_credential"), "warn")),
        h("td", {}, POWERS.filter((power) => app.powers[power]).map((power) => badge(t(`apps.power.${power}`), power === "delete" ? "danger" : "")),
          ` ${t("apps.keys_count", { count: app.schema.length })}`,
          app.origins.length ? [" ", badge(t("apps.badge.signin"))] : null,
          app.allowTokens ? [" ", badge(t("apps.badge.tokens"))] : null),
        h("td", { class: "actions" }, button(t("common.edit"), () => editApp(app, data.sso)))))
        : h("tr", {}, h("td", { colSpan: 4, class: "muted" }, t("apps.none"))))));
}

/** What an app's backend runs on every request. */
const snippet = (sso) => `// On every request, in your app's backend:
const token = query.chancela_code ?? cookies["chancela_app_session"];
const answer = await fetch("${sso.origin}/api/v1/sessions/resolve", {
  method: "POST",
  headers: { Authorization: "Bearer " + CHANCELA_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({ token, return_url: currentUrl }),
}).then((response) => response.json());
if (answer.next) return redirect(answer.next, { "Set-Cookie": answer.set_cookie }); // to sign in, or back here signed in
// answer.email, answer.admin and answer.props: the person is signed in.`;

/** The app's schema, read only: the app defines it through the API, or an administrator loads a file. */
function schemaTable(keys) {
  if (!keys.length) return h("p", { class: "muted" }, t("apps.schema_none"));
  return h("table", {},
    h("thead", {}, h("tr", {}, ["schema.key", "schema.type", "schema.default", "schema.description"].map((key) => h("th", {}, t(key))))),
    h("tbody", {}, keys.map((def) => h("tr", {},
      h("td", {}, h("code", {}, def.key), " ", def.required ? badge(t("schema.required"), "warn") : null, def.selfVisible ? badge(t("schema.visible")) : null),
      h("td", {}, def.type, def.allowed ? h("small", {}, ` (${def.allowed.join(", ")})`) : null),
      h("td", {}, def.default === null ? "—" : h("code", {}, JSON.stringify(def.default))),
      h("td", {}, def.description)))));
}

async function editApp(app, sso) {
  const path = `/api/admin/apps/${encodeURIComponent(app.id)}`;
  const message = h("div");
  const name = h("input", { type: "text", required: true, maxLength: 60, value: app.name });
  const powers = Object.fromEntries(POWERS.map((power) => [power, h("input", { type: "checkbox", checked: app.powers[power] })]));
  const allowTokens = h("input", { type: "checkbox", checked: app.allowTokens });
  const origins = h("textarea", { rows: 3, value: app.origins.join("\n"), placeholder: "https://app.example.org", spellcheck: false });
  const code = snippet(sso);

  const save = async (event) => {
    event.preventDefault();
    const result = await call("PATCH", path, {
      name: name.value,
      powers: Object.fromEntries(POWERS.map((power) => [power, powers[power].checked])),
      origins: origins.value.split("\n").map((line) => line.trim()).filter(Boolean),
      allowTokens: allowTokens.checked,
    });
    result.ok ? show() : message.replaceChildren(notice(problem(result.data)));
  };
  const act = (action, question, done) => async () => {
    if (!confirm(question)) return;
    const result = action === "delete" ? await call("DELETE", path) : await call("POST", `${path}/${action}`);
    result.ok ? done(result.data) : message.replaceChildren(notice(problem(result.data)));
  };
  // Loading a file replaces the whole schema, as the app itself would through the API.
  const picker = h("input", { type: "file", accept: ".json,application/json,application/schema+json", hidden: true, onchange: () => picker.files[0] && load(picker.files[0]) });
  const load = async (file) => {
    let doc;
    try {
      doc = JSON.parse(await file.text());
    } catch {
      return message.replaceChildren(notice(problem({ error: "invalid_file" })));
    }
    if (!confirm(t("apps.schema_replace_confirm", { name: app.name, file: file.name }))) return;
    const result = await call("PUT", `${path}/schema`, doc);
    if (!result.ok) return message.replaceChildren(notice(problem(result.data)));
    await show();
    root.prepend(notice(t("apps.schema_replaced", { created: result.data.created.length, updated: result.data.updated.length, removed: result.data.removed.length, dropped: result.data.dropped }), "ok"));
  };

  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, app.name), button(t("common.back"), show)),
    message,
    h("form", { class: "card", onsubmit: save },
      field(t("apps.name"), name),
      h("h3", {}, t("apps.powers")),
      h("p", { class: "muted" }, t("apps.powers_hint")),
      POWERS.map((power) => check(t(`apps.power.${power}`), powers[power], t(`apps.power.${power}_hint`))),
      h("h3", {}, t("apps.signin")),
      h("p", { class: "muted" }, t("apps.signin_hint")),
      field(t("apps.origins"), origins, t("apps.origins_hint")),
      h("h3", {}, t("apps.tokens")),
      check(t("apps.tokens_allow"), allowTokens, t("apps.tokens_hint")),
      h("div", { class: "buttons" }, h("button", { type: "submit", class: "primary" }, t("common.save")))),
    h("section", { class: "card" },
      h("h3", {}, t("apps.schema")),
      h("p", { class: "muted" }, t("apps.schema_hint")),
      h("p", { class: "muted" }, t("apps.admin_note")),
      schemaTable(app.schema),
      picker,
      h("div", { class: "buttons" },
        app.schema.length ? h("a", { class: "button", href: `${path}/schema`, download: "chancela-schema.json", title: t("schema.export_hint") }, t("schema.export")) : null,
        button(t("schema.import"), () => picker.click()))),
    h("section", { class: "card" },
      h("h3", {}, t("apps.snippet")),
      h("p", { class: "muted" }, t("apps.snippet_hint")),
      h("pre", { class: "secret" }, code),
      h("div", { class: "buttons" }, button(t("apps.copy"), () => navigator.clipboard?.writeText(code)))),
    h("section", { class: "card" },
      h("h3", {}, t("apps.credential")),
      h("p", {}, app.hasCredential ? [h("code", {}, `${app.keyPrefix}…`), ` ${t("apps.rotated_at", { date: when(app.rotatedAt ?? app.createdAt) })}`] : t("apps.no_credential")),
      h("div", { class: "buttons" },
        button(app.hasCredential ? t("apps.rotate") : t("apps.generate"), act("rotate", t("apps.rotate_confirm"), (data) => reveal(data.credential))),
        app.hasCredential ? button(t("apps.revoke"), act("revoke", t("apps.revoke_confirm"), show), "danger") : null,
        button(t("apps.delete"), act("delete", t("apps.delete_confirm", { name: app.name }), show), "danger"))));
}

// ---- Audit log --------------------------------------------------------------

const ACTIONS = ["login", "user", "root", "app", "token"];

async function showAudit() {
  const actor = h("input", { type: "search", placeholder: t("audit.actor") , "aria-label": t("audit.actor") });
  const target = h("input", { type: "search", placeholder: t("audit.target") , "aria-label": t("audit.target") });
  const action = h("select", { "aria-label": t("audit.action") }, h("option", { value: "" }, t("audit.all")), ACTIONS.map((group) => h("option", { value: `${group}.` }, t(`audit.group.${group}`))));
  const body = h("tbody");
  const more = button(t("common.more"), () => load(false));
  let next = null;

  async function load(reset) {
    const query = new URLSearchParams({ actor: actor.value, target: target.value, action: action.value, before: reset ? "" : next ?? "" });
    const { ok, data } = await call("GET", `/api/admin/audit?${query}`);
    if (!ok) return root.prepend(notice(problem(data)));
    if (reset) body.replaceChildren();
    for (const entry of data.entries) {
      const detail = Object.keys(entry.detail).length ? JSON.stringify(entry.detail) : "";
      body.append(h("tr", {},
        h("td", { class: "nowrap" }, when(entry.at)),
        h("td", {}, entry.actor, " ", badge(t(`audit.actor.${entry.actorType}`))),
        h("td", {}, t(`audit.action.${entry.action}`)),
        h("td", {}, entry.target),
        h("td", {}, detail ? h("code", { class: "detail" }, detail) : null),
        h("td", { class: "muted nowrap" }, entry.ip)));
    }
    if (!body.children.length) body.append(h("tr", {}, h("td", { colSpan: 6, class: "muted" }, t("audit.none"))));
    next = data.next;
    more.hidden = !next;
  }

  let timer;
  const refresh = () => { clearTimeout(timer); timer = setTimeout(() => load(true), 250); };
  for (const input of [actor, target, action]) input.addEventListener("input", refresh);
  root.replaceChildren(
    h("div", { class: "toolbar" }, h("h2", {}, t("nav.audit")), actor, action, target),
    h("table", {}, h("thead", {}, h("tr", {}, ["audit.when", "audit.actor", "audit.action", "audit.target", "audit.detail", "audit.ip"].map((key) => h("th", {}, t(key))))), body),
    more);
  await load(true);
}

show();
