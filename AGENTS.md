# Chancela

This project is built with Redoma. Its rules for agents are in `redoma/AGENTS.md`: read and follow them before doing anything. The rules below are Chancela's and come on top of them.

## Chancela is a product that organizations copy

An organization forks Chancela (or creates a repository from it), puts its brand in `sandbox/public/label/` and publishes it. `npm run update` then brings each new Chancela version to that copy.

- `sandbox/public/label/` (`label.json`, `theme.css`, `logo.svg`, `favicon.svg`, `fonts/`) is the organization's. In Chancela's own repository it holds Moljud's brand, which is not under the MIT license (`LICENSE-BRAND.md`): never copy it into code, docs or anything outside that folder. `npm run update` never overwrites or deletes anything there; it only adds files that are missing. Changing the brand is done there, never in code.
- Everything else belongs to Chancela, and `npm run update` overwrites it: `sandbox/`, `deps/`, `redoma/`, `chancela/`, `docs/` and the root files such as this one. In a fork, changes outside the label folder are lost on the next update unless the path is listed in `package.json` → `chancela.keep`. Say so when a user of a fork asks for such a change.
- `chancela/` holds Chancela's own commands: `npm run update` (`chancela/update.ts`) and `npm run update-redoma` (`chancela/update-redoma.ts`). They run under Node, not in the sandbox. Check their types with `npx tsc -p chancela/tsconfig.json`.

## Updates

- `npm run update` updates Chancela, from `package.json` → `chancela.updateFrom` or, by default, `https://github.com/Moljud-Open-Source/Chancela.git#main`. It brings the Redoma engine that Chancela version was tested with.
- `npm run update-redoma` updates only the Redoma engine (`redoma/` and `deps/`) to the newest Redoma, then puts Chancela's scripts back in `package.json`.
- Never run either of them. They are the user's call.
