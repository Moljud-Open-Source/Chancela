# Using the panel

For the administrators of a Chancela installation. By the end you will have created users, registered an app and seen what it keeps about each person.

The panel has three tabs: **Users**, **Apps** and **Audit log**.

## What a user is made of

Each user is an e-mail, a flag saying whether the person is an **administrator of Chancela**, and whether they are active. Every app sees those: an app that trusts Chancela usually lets its administrators do everything.

Everything else about a person is **props**, and each app has its own. A prop is one piece of information such as `role` or `department`; the list of props an app keeps, with the type and rules of each, is that app's **schema**. The app itself defines it, through the API, from its own code (see [api.md](api.md)): the developer knows which props the app needs, and the schema lives in the app's repository. The panel shows each app's schema and lets you fill in, for each user, the props of each app. Nothing outside a schema is accepted, whoever sends it.

Two apps may both have a prop called `role`: they are two different props, each visible to its app only.

## 1. Users

The e-mail is case-insensitive and is the user's id everywhere, including the API.

- **New user**: e-mail, whether the person is an administrator, and the props of each app that has a schema. The form is generated from the schemas; keys with a default come filled in.
- **Edit the props** of a user, app by app. Values are checked against the app's schema.
- **Make administrator** or remove the role: an administrator has the same powers as the root over users and apps, and every app learns that the person is an administrator. You cannot change yourself.
- **Deactivate** keeps the props and can be undone. A deactivated person cannot sign in, and the API answers `"active": false` with no props for them.
- **Delete permanently** is final. Chancela keeps no backups, and the audit log keeps the e-mail. Prefer deactivating whenever it is enough.
- **Release the Google account**: the first time an e-mail signs in, Chancela remembers which Google account used it. The same e-mail arriving from another Google account is refused until an administrator releases it here. This protects against an e-mail that was reassigned to someone else.
- **Convert a stale root**: after `CHANCELA_FIRST_ROOT_EMAIL` changes, the old root appears as "no longer authorized by the environment". Converting turns it into an ordinary user; you can then promote it if it should stay an administrator.

A common user who signs in sees only **My profile**: their e-mail, and, for each app, the props the app marked as "visible to the user", read only; and **API tokens**, when some app accepts them (see below).

## 2. Apps: register a system

An **app** is one of your systems. It gets a **credential** (a secret it sends with every API call), a schema of its own and a set of powers. Everything an app may do is decided here and nowhere else.

1. Open **Apps** → **Create app** and give it a name. The panel shows the credential, which starts with `chk_`, **once**. Copy it now and hand it to the app's developer through a secure channel. It is never shown again; if it is lost, rotate it.

2. **Powers.** Five boxes, all off. Each one makes a leaked credential more dangerous, so tick only what the app does:
   - **List users**: read the whole directory, not only e-mails the app already knows.
   - **Create users**: add common users (never administrators).
   - **Deactivate users**: reversible.
   - **Remove users**: final, no backup. Capped at 30 per hour per app. Prefer "deactivate".
   - **Write its props**: change the values of its own props. An app that only reads what administrators fill in does not need it. Reading its own props, and defining its schema, never need a power.

3. **Schema.** Once the app has sent its schema, the card lists its props: name, type, required, default, allowed values, and whether the person sees it on their own profile. **Export JSON** downloads it as `<app>-schema.json`, a [JSON Schema](https://json-schema.org/) document (draft 2020-12) that any validator can use and that you can keep in version control. **Load JSON** sends a file in the same form in the app's name, exactly as the app would: the whole schema is replaced, a key left out is removed with its values, and a stored value that no longer fits goes back to the key's default. The panel asks for confirmation and then reports what was created, changed, removed and dropped. Use it to prepare props before the app is deployed, or to fix a schema by hand; the app will send its own again when it starts.

   ```json
   {
     "type": "object",
     "properties": {
       "role": { "type": "string", "enum": ["user", "administrator"], "default": "user", "x-chancela-selfVisible": true },
       "tags": { "type": "array", "items": { "type": "string" } }
     },
     "required": ["role"]
   }
   ```

   `x-chancela-selfVisible` is Chancela's own field ("visible to the user"). Validators ignore it, except those in a strict mode, such as Ajv's default: there, register it (`ajv.addKeyword("x-chancela-selfVisible")`). A rule Chancela does not apply (`pattern`, `minimum`, nested objects…) makes the file fail with the key and the rule, instead of being silently ignored.

4. **Sign-in for this app** (optional). If the app will let Chancela sign its users in, list the app's **sites**, one per line, as `https://app.example.org` (up to 10; plain `http://` only for `localhost`). People are only ever sent back to these. Once saved, the panel shows a **sign-in** badge next to the app and, under **Code for the app**, the lines the developer pastes into the app's backend. How it works is in [signin.md](signin.md).

5. **Personal API tokens** (optional). Tick *Allow personal API tokens for this app* if people should be able to use the app without a browser, from a script or an agent. Each person then finds **API tokens** in their own profile, where they create a token for this app (a name, and a validity of up to 365 days), see the ones they have and revoke them. The app sees a token as that person, with the same props. A token is shown once, works for this app alone, and stops working when it expires, when its owner revokes it, when the person is deactivated or deleted, or when you untick this box (which revokes every token made for the app). Creating and revoking are recorded in the audit log.

6. Give the developer the credential, the app's address in Chancela and a link to [api.md](api.md).

Later: **Rotate credential** issues a new one and the old one stops working at once. **Revoke** leaves the app with none. **Delete app** removes it, its schema, every value of its props, its sites and every sign-in it was given.

## 3. Audit log

Read only. Every sign-in (accepted or refused), every change to users, props, apps, schemas, sites and credentials, with who did it (an administrator, an app or the system), to whom, when and from which address. Writes made by apps appear under the app's name, and a change of props says which app's props changed. Filter by actor, action or target. Nothing in the panel edits or deletes it, and it never contains a secret, a credential or a token.

## Good to know

- **No backups.** Chancela keeps no copy of what is deleted, including the values an app's schema change dropped.
- **Personal data.** Deleting a user is final, but the audit log keeps their e-mail. Deactivating keeps e-mail and props indefinitely. Decide your organization's policy.
- **Spanish** was translated by an AI agent. Have a fluent person review `sandbox/i18n/es.ts` before real use.
- **Not in this version:** other kinds of sign-in, signing someone out of everything from an app, users editing their own props, nested props, bulk edits of users, import and export of users, webhooks, and receiving new versions of this template without redoing your brand.
