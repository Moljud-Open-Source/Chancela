# Chancela

This project is built with Redoma. Its rules for agents are in `redoma/AGENTS.md`: read and follow them before doing anything. The rules below are Chancela's and come on top of them.

## Chancela is a product that organizations copy

An organization forks Chancela (or creates a repository from it), puts its brand in `sandbox/public/label/` and publishes it. `node sync/chancela.ts` then brings each new Chancela version to that copy.

- `sandbox/public/label/` (`label.json`, `theme.css`, `logo.svg`, `favicon.svg`, `fonts/`) is the organization's. In Chancela's own repository it holds Moljud's brand, which is not under the MIT license (`LICENSE-BRAND.md`): never copy it into code, docs or anything outside that folder. An update never overwrites or deletes anything there; it only adds files that are missing. Changing the brand is done there, never in code.
- Everything else belongs to Chancela, and an update overwrites it: `sandbox/`, `deps/`, `redoma/`, `docs/` and the root files such as this one. In a fork, changes outside the label folder are lost on the next update unless the path is in the `never` list of the fork's `sync/chancela.ts`. Say so when a user of a fork asks for such a change.
- `sync/` holds the update scripts: `sync/chancela.ts`, `sync/redoma.ts` and `sync/sources.ts` (where each one downloads from). Each script lists everything its update writes. They run under Node, not in the sandbox; `npm run check -w redoma` checks their types. The folder belongs to each copy: an update never overwrites it, so a change made to these scripts here reaches a copy only as a difference the update shows.
- `chancela/cli.js` only lets a copy's last `npm run update` finish. Remove the folder in the version after this one.

## Updates

- `node sync/chancela.ts` updates Chancela, from the address in `sync/sources.ts` (by default `https://github.com/Moljud-Open-Source/Chancela.git#main`). It brings the Redoma engine that Chancela version was tested with.
- `node sync/redoma.ts` updates only the Redoma engine (`redoma/` and `deps/`) to the newest Redoma.
- Never run either script. They are the user's call.
