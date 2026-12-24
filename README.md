# Chancela

Every system of an organization keeps its own list of users, its own idea of who is an administrator and its own way of signing people in. When someone joins, leaves or changes role, each system has to be updated by hand, and they drift apart.

Chancela solves that with **one directory**. People are identified by e-mail, and every system learns from Chancela whether a person is an **administrator** of the organization. Beyond that, each system keeps its own **props** about people (for example `role`, `department`, `usertype`): the system defines their format through the API, and only that system reads and writes them, while administrators fill them in from one panel. Each system has its own credential, and writing, listing, creating and removing users are powers that are off until an administrator ticks them.

Chancela can also **sign people in to those systems**: someone who signed in here is signed in to them too, whether they run on the same domain or on another one. A system that prefers its own sign-in keeps it and only asks "who is this e-mail, and what do I know about them?".

Chancela is white-label: your organization forks it, puts its brand on it and publishes it, and `node sync/chancela.ts` brings each new version of Chancela while keeping your brand. It runs on Cloudflare Workers (the free plan is enough) or on a Linux server, and the panel is in English, Portuguese and Spanish.

## Documentation

| You want to | Read |
|---|---|
| Install Chancela | [Setup](#setup), below |
| Create users, register an app, fill in its props | [docs/panel.md](docs/panel.md) |
| Sign people in to an app, on the same domain as Chancela or on another one | [docs/signin.md](docs/signin.md) |
| Call the API from an app | [docs/api.md](docs/api.md) |
| Know what is protected and what is your responsibility | [SECURITY.md](SECURITY.md) |
| Get the newest version of Chancela | [Updating](#updating), below |

[docs/plan.md](docs/plan.md) is the original design, in Portuguese. [redoma/README.md](redoma/README.md) is the manual of the template Chancela is built on.

## Setup

No terminal is needed, except for naming the project (see the note after step 6).

1. **Create your repository.** On [Chancela's page on GitHub](https://github.com/Moljud-Open-Source/Chancela), press **Fork**. A fork of a public repository is public; for a private one, press **Use this template** → **Create a new repository** and make it private. Both can be updated the same way (see [Updating](#updating)).

2. **Put your brand in `sandbox/public/label/`.** This is the only folder you change: updates never overwrite it. It comes with Moljud's brand, which is not open source: to redistribute Chancela as your own product, replace all of it (see [License](#license)). You can edit these files on GitHub itself:
   - `label.json`: the name, the tagline, the footer and the default language (`"en"`, `"pt"` or `"es"`). The tagline and the footer accept one text, or one per language: `{ "pt": "…", "en": "…", "es": "…" }`.
   - `theme.css`: the colors and the fonts.
   - `logo.svg` and `favicon.svg`.
   - `fonts/`: the fonts `theme.css` uses. Keep them or delete them along with their `@font-face` lines.

3. **Create the Google sign-in.** In the [Google Cloud console](https://console.cloud.google.com/apis/credentials): **Create credentials** → **OAuth client ID** → type **Web application**. In **Authorized redirect URIs** add `https://<your address>/auth/google/callback`. You only know the address after step 4, so come back and fix it then: it has to match exactly. Download the client's JSON right away; Google may not show the client secret again.

4. **Create the Worker.** In the [Cloudflare dashboard](https://dash.cloudflare.com): **Workers & Pages** → **Create application** → **GitHub** → pick your repository. For the project name, use the `name` written in `wrangler.jsonc`. Leave the build command empty, keep the deploy command it suggests, and press **Save and Deploy**. The page shows your address.

5. **Set the four settings.** In the Worker: **Settings** → **Variables and Secrets** → **Add**, each with type **Secret**:

   | Name | Value |
   |---|---|
   | `CHANCELA_INTERNAL_AUTH_TYPE` | `google` (the only value accepted) |
   | `CHANCELA_GOOGLE_CLIENT_ID` | the `client_id` from step 3 |
   | `CHANCELA_GOOGLE_CLIENT_SECRET` | the `client_secret` from step 3 |
   | `CHANCELA_FIRST_ROOT_EMAIL` | the Google e-mail of the first administrator |

   Press **Deploy** to apply them. While one is missing or wrong, the login page says which one, by name, and repeats these instructions.

6. **Open the address and sign in** with that e-mail. You are in the panel: continue in [docs/panel.md](docs/panel.md).

From then on, every push to the main branch publishes the new version. The settings stay.

> **Name the project before the first publication.** A fresh copy of Chancela is still named `redoma`. On a computer, run `npm install` and `npm run rename chancela` (or your own name) once, and commit the result. Renaming a published app later creates a new, empty one.

### The root administrator

The e-mail in `CHANCELA_FIRST_ROOT_EMAIL` is the root. It signs in without being registered, administers everything and cannot be deleted, deactivated or demoted. Its power comes from that setting alone.

- **Typed the wrong e-mail, or lost that Google account?** Correct the setting in Cloudflare, press Deploy, and sign in with the new e-mail. Nobody is locked out for good.
- **Changing the root** takes everything from the old one at once: it administers nothing and cannot sign in. It stays in the users list, marked "no longer authorized by the environment", until an administrator deletes it or converts it into a normal user. If the old root should keep administering, convert it and then promote it.
- Whoever controls the Cloudflare dashboard controls Chancela. Protect that account with two-factor authentication.

## On your computer

Needs [Node.js](https://nodejs.org) 22.18 or newer.

```bash
npm install
```

```bash
npm run test
```

```bash
npm run dev
```

`npm run dev` needs the four settings on your machine too. Run `npm run secret set NAME` for each one; the value is typed at a hidden prompt and stored in `.dev.vars`, which Git ignores. Add `http://localhost:3000/auth/google/callback` to the redirect URIs of your Google client. Publishing from a terminal and running as a Linux service are in [redoma/README.md](redoma/README.md).

## Updating

New versions of Chancela are published in [its repository](https://github.com/Moljud-Open-Source/Chancela). On a computer, in your repository's folder, with everything committed:

```bash
node sync/chancela.ts
```

It downloads the newest Chancela, lists every file that will change, asks you to confirm, applies it and checks that the app still passes. Then commit and push; if you publish through Git, the push publishes the new version. To have the update commit for you when the checks pass:

```bash
node sync/chancela.ts --commit
```

`sync/chancela.ts` is a short file in your copy, and it is the complete list of what the update writes. Open it to see what an update touches, and edit it to change that:

- **Kept:** your brand in `sandbox/public/label/` (when a new version adds a file there, it is only added if you do not have it), everything in `sync/`, the project's name and settings in `package.json`, `wrangler.jsonc`, and your settings in Cloudflare.
- **Replaced:** what the script lists under `replace`: the app, the engine (`redoma/`, `deps/`), the docs and the root files such as this README. A change you made there is overwritten. To protect a file or folder, add it to `never` in the script.
- **Where from:** Chancela's main branch. To follow another repository, branch, tag or commit, edit the address in `sync/sources.ts`.
- **Undo, before committing:** `git checkout HEAD -- . && git clean -fdq && npm install`.

Each Chancela version brings the version of [Redoma](https://github.com/Moljud-Open-Source/Redoma), the engine it runs on, that it was tested with. To move only the engine to the newest Redoma there is a separate script, `node sync/redoma.ts`; it is mainly for whoever maintains Chancela.

**A copy that still has `npm run update`** runs it one last time. It brings this version, moves the copy to `sync/` and removes the old command. If you had `chancela.keep` in `package.json`, add those paths to `never` in `sync/chancela.ts`.

**A copy from before `redoma/`** (it has the folders `engine/` and `scripts/`) is moved once, by hand. With everything committed, in its folder:

```bash
git clone --depth 1 https://github.com/Moljud-Open-Source/Chancela.git ../chancela-new
```

```bash
cp -r ../chancela-new/redoma ../chancela-new/deps ../chancela-new/sync . && rm -rf engine scripts ../chancela-new && git add -A && git commit -m "Move to sync/"
```

```bash
node sync/chancela.ts
```

### Updating on GitHub, with a web request

Your copy has a workflow, `.github/workflows/sync.yml`, that runs the same update on GitHub and commits it when the app passes, so no one has to be at a terminal. In a fork, open the **Actions** tab once and enable workflows. Then start it in **Actions** → **Sync** → **Run workflow**, or from anywhere with a request:

```bash
curl -X POST https://api.github.com/repos/OWNER/REPOSITORY/dispatches \
  -H "Authorization: Bearer TOKEN" -H "Accept: application/vnd.github+json" \
  -d '{"event_type":"sync"}'
```

`TOKEN` is a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Contents: Read and write** on your repository only. To get a pull request to review instead of a commit, send `{"event_type":"sync","client_payload":{"pull_request":true}}`. An update whose checks fail pushes nothing. The request runs `sync/chancela.ts`; `"script":"redoma"` in `client_payload` runs `sync/redoma.ts` instead. The options are in [redoma/README.md](redoma/README.md#updating-on-github).

A copy made before this workflow gets it by running `node sync/chancela.ts` once on a computer, after adding `".github/workflows/sync.yml"` to `addOnly` in that script (the update shows you the line).

## Behind another domain

Chancela tells Google, the panel and the apps its own address, and by default that is the address the server sees. When people reach the installation through a domain that only forwards to it (a proxy in front of the `workers.dev` address, or your own proxy on Linux), the two differ: Google shows the wrong address or refuses the redirect URI, and the panel refuses changes.

Set one more setting, the same way as the four above: `CHANCELA_PUBLIC_ORIGIN`, with the address people open, such as `https://id.example.org` (only the site, nothing after it). Then register `https://id.example.org/auth/google/callback` in the redirect URIs of your Google client. From then on people sign in only through that address. A domain attached to the Worker itself (**Settings** → **Domains & Routes**) does not need this.

## License

The code is open source, under the [MIT license](LICENSE).

The brand in `sandbox/public/label/` (name, tagline, footer, colors, logo and icon) belongs to Moljud and is not under the MIT license: see [LICENSE-BRAND.md](LICENSE-BRAND.md). To redistribute Chancela as your own product, proprietary or white-label, replace everything in that folder with your own brand. The fonts in `sandbox/public/label/fonts/` are under the SIL Open Font License, whose text is next to them.
