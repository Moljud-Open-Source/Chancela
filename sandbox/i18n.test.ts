import type { Tests } from "../deps/testing.ts";
import { pickLanguage, TEXTS } from "./i18n.ts";
import { DEFAULT_LANGUAGE } from "./label.ts";
import { SECRETS } from "./testkit.ts";

export default function ({ test, assert }: Tests) {
  test("the three language files have exactly the same keys, none empty", () => {
    const keys = Object.keys(TEXTS.en).sort();
    for (const language of ["pt", "es"] as const) {
      assert.equal(Object.keys(TEXTS[language]).sort(), keys, `${language} has the same keys as en`);
    }
    for (const [language, texts] of Object.entries(TEXTS)) {
      for (const [key, text] of Object.entries(texts)) assert(text.trim() !== "", `${language}: "${key}" has a text`);
    }
  });

  test("placeholders such as {email} are the same in the three languages", () => {
    const holes = (text: string) => (text.match(/\{[a-z]+\}/g) ?? []).sort();
    for (const [key, text] of Object.entries(TEXTS.en)) {
      for (const language of ["pt", "es"] as const) {
        assert.equal(holes(TEXTS[language][key as keyof typeof TEXTS.en]), holes(text), `${language}: "${key}"`);
      }
    }
  });

  test("language: the cookie wins, then the browser, then the default", () => {
    const request = (headers: Record<string, string>) => new Request("https://chancela.test/login", { headers });
    assert.equal(pickLanguage(request({ Cookie: "chancela_lang=es", "Accept-Language": "pt-BR" }), "en"), "es");
    assert.equal(pickLanguage(request({ "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8" }), "en"), "pt");
    assert.equal(pickLanguage(request({ "Accept-Language": "fr;q=0.9, es-AR;q=0.5, en;q=0.7" }), "pt"), "en");
    assert.equal(pickLanguage(request({ "Accept-Language": "de-DE,fr;q=0.8" }), "pt"), "pt", "a language we do not have falls to the default");
    assert.equal(pickLanguage(request({ Cookie: "chancela_lang=xx" }), "es"), "es", "an unknown cookie is ignored");
    assert.equal(pickLanguage(request({}), "en"), "en");
  });

  test("the login page answers in the language asked for, and the selector remembers it", { secrets: SECRETS }, async (app) => {
    const inPortuguese = await (await app.fetch("/login", { headers: { "Accept-Language": "pt-BR" } })).text();
    assert(inPortuguese.includes("Entrar com o Google") && inPortuguese.includes('<html lang="pt">'));
    const inSpanish = await (await app.fetch("/login", { headers: { "Accept-Language": "es" } })).text();
    assert(inSpanish.includes("Iniciar sesión con Google"));
    // The default comes from the brand (label.json), so this holds for any brand.
    const inDefault = await (await app.fetch("/login", { headers: { "Accept-Language": "ja" } })).text();
    assert(inDefault.includes(TEXTS[DEFAULT_LANGUAGE]["login.google"]) && inDefault.includes(`<html lang="${DEFAULT_LANGUAGE}">`), "a language we do not have falls to the default of the installation");

    const chosen = await app.fetch("/lang/es?back=/login");
    assert.equal(chosen.status, 302);
    assert.equal(chosen.headers.get("Location"), "/login");
    const remembered = chosen.headers.getSetCookie()[0].split(";")[0];
    const page = await (await app.fetch("/login", { headers: { Cookie: remembered, "Accept-Language": "pt-BR" } })).text();
    assert(page.includes("Iniciar sesión con Google"), "the choice wins over the browser");

    assert.equal((await app.fetch("/lang/es?back=//evil.example")).headers.get("Location"), "/", "never redirects to another site");
  });
}
