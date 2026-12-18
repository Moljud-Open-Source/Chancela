# Security

The documentation of the installation is in the [README](README.md) and in [docs/](docs/).

## Reporting a problem

Please do not open a public issue for a vulnerability. Report it privately through GitHub (**Security** → **Report a vulnerability**) in the repository of the Chancela template. If the problem is in *your organization's* installation (a leaked credential, a wrong permission), talk to its administrators instead.

## How Chancela protects an installation

- **Sign-in to the panel** is Google only, with the authorization code flow, `state`, `nonce` and PKCE. Chancela requires `email_verified` and checks the audience, issuer and expiry of the ID token. The token is received directly from Google over HTTPS, in answer to a request that carries the client secret; its signature is not verified a second time.
- **Sessions** are a random token in a `__Host-` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`), valid for 12 hours. The database stores only its SHA-256 hash. The user is looked up again on every request, so deactivating or demoting someone takes effect at once.
- **Sign-in for the apps** never hands out the panel's session. An app gets a separate random token, issued to that app alone in exchange for a one-time code; the database stores only its hash. It is accepted only while the session it came from exists, so signing out, expiry, deactivating or deleting the user ends it at once. It opens nothing in Chancela itself, and an app can only ask about it with its credential. Chancela sets no cookie for a parent domain: nothing a sign-in here produces reaches another site by itself.
- **People are sent back only to registered sites.** An app's sign-in address is refused, with an error page and no redirect, unless the return address is on a site an administrator registered for that app. The code that goes back lasts 60 seconds, works once and only for that app. While someone signs in, the way back is kept as a path of Chancela itself, checked again when used.
- **An e-mail is tied to the Google account that first used it.** The same e-mail arriving from another account is refused until an administrator releases it. The root is the exception: its authority is the environment setting.
- **The panel's routes** accept changes only with a header that Chancela's own pages add, and only when the browser reports the same origin. Pages carry a strict Content-Security-Policy (no inline or third-party scripts) and cannot be framed.
- **App credentials** are 256 random bits, shown once. The database stores only their SHA-256 hash and a short prefix to recognise them. Wrong credentials are counted per client address: after 20 in ten minutes, that address is refused for the rest of the window.
- **Apps** see only their own props, which they define themselves, and whether a person is an administrator of Chancela. Writing props is a power, off by default, and every write passes through the app's schema. Listing, creating, deactivating and removing users are off by default too. Apps cannot create, deactivate or remove administrators, and removals are capped at 30 per hour per app.
- **The audit log** records sign-ins (accepted and refused), every change to users, props, apps, schemas and credentials, with who, when and from where. Nothing in the app edits or deletes it, and it never holds a secret, a credential or a token.

## What is your responsibility

- **Whoever controls the Cloudflare account controls Chancela**: they can change the root e-mail and read the database. Protect that account with two-factor authentication.
- **Making someone an administrator of Chancela makes them one in every app that trusts it.** The power "write its props" lets an app change what it stores about people, such as its own `role`: grant it only to apps that need it, and read the audit log.
- **Each app with its own sign-in must verify the e-mail before asking Chancela about it.** See the warning at the top of [docs/api.md](docs/api.md).
- **An app decides how fresh its answer is.** An app that asks Chancela on every request follows a sign-out at once; one that remembers the answer keeps accepting the person until it asks again.
- **Registering a site for an app** lets that app send people to sign in and receive them back there. Register only the app's real addresses.
- **"List", "create" and above all "remove users" make a leaked credential much worse.** Removal is final and Chancela has no backup of its own.
- **Personal data**: deleting a user is final, but the audit log keeps their e-mail. Deactivating keeps the e-mail and the props indefinitely.

## Known limits of this version

- An app that receives `403 user_protected` when trying to deactivate or remove someone can infer that the person is an administrator of Chancela.
- An app's schema is replaced in one transaction, but a value written by that app in the same instant, through another request, could be left outside the new rule until the schema is sent again.
- The sign-in for apps keeps nothing on the app's side between sending a person away and receiving them back. An attacker can therefore sign in as themselves and get a victim to open the address they were sent back to, within the code's 60 seconds, leaving the victim signed in to the app as the attacker. [docs/signin.md](docs/signin.md) says how an app that needs to can close this.
- An app cannot end a person's sign-in at Chancela, only its own.
- Behind a proxy that does not report the public address (a domain that forwards to the Worker, or an own Linux server), the origin check of the panel and the Google redirect URI can fail. The service then refuses to work; it does not become less safe. `CHANCELA_PUBLIC_ORIGIN` sets that address: it is read from the installation's settings, never from a header of the request, so a visitor cannot change it.
