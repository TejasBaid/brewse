# Releasing Brewse

Brewse ships as signed, notarized macOS builds (separate arm64 and x64 `.dmg` + `.zip`)
made by electron-builder from `electron-builder.yml`. Installed copies update themselves
from the published feed with electron-updater (`src/main/updater.ts`).

## One-time setup

1. **Bundle id.** `appId` in `electron-builder.yml` is a placeholder (`co.brewse.app`).
   Set it to a reverse-DNS name you control before the first public release and never change
   it afterwards: macOS keys keychain items (cookie encryption), permissions and updates on it.
2. **Publish target.** Set `publish.owner` / `publish.repo` in `electron-builder.yml`, or switch
   to the commented `generic` provider and set its `url`.
3. **Signing certificate.** A *Developer ID Application* certificate (Apple Developer Program,
   Account > Certificates). Either:
   - have it in your login keychain (electron-builder finds it), or
   - export it as `.p12` and set `CSC_LINK` (path or base64 of the .p12) and `CSC_KEY_PASSWORD`
     (what CI should use).
4. **Notarization.** Set one of these sets of variables; without them notarization is skipped
   with a warning and Gatekeeper will block the download on other Macs.
   - `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` (appleid.apple.com > App-Specific Passwords),
     `APPLE_TEAM_ID`
   - or an App Store Connect API key: `APPLE_API_KEY` (path to the .p8), `APPLE_API_KEY_ID`,
     `APPLE_API_ISSUER` (recommended for CI)
5. **Publishing.** `GH_TOKEN`: a GitHub token with `contents: write` on the repo.

Keep all of these in your shell or CI secrets, never in `.env` (which is not packaged, but is
easy to commit by mistake).

## Building

| Command | What it makes |
|---|---|
| `npm run dist:dir` | `dist/mac-arm64/Brewse.app` for the current arch only, no installer. Fast check. |
| `npm run dist` | `dist/Brewse-<version>-{arm64,x64}.{dmg,zip}` plus `latest-mac.yml`, signed and notarized if the variables above are set. |
| `npm run release` | `dist`, then uploads everything to the publish target. |

For an unsigned local build on a machine that has a certificate, set
`CSC_IDENTITY_AUTO_DISCOVERY=false`. Unsigned builds launch locally but cannot update and are
blocked by Gatekeeper elsewhere.

**x64 builds and the Claude Code binary.** The Claude Agent SDK brings in one Claude Code
binary per platform as an optional dependency, and npm installs only the one for the machine
it runs on. Each arch's build packs only its own binary. To make the x64 build carry one too
when building on Apple Silicon, install it before building:

```sh
npm install --no-save --force @anthropic-ai/claude-agent-sdk-darwin-x64@$(node -p "require('@anthropic-ai/claude-agent-sdk/package.json').version")
```

Without it the x64 app relies on a Claude Code the user installed themselves.

## Cutting a release

Versions follow semver; the git tag is `v<version>`.

**Stable**

```sh
npm version 0.2.0            # bumps package.json, commits, tags v0.2.0
npm run release              # builds and uploads to a *draft* GitHub release
git push --follow-tags
```

Check the draft on GitHub (artifacts, notes), then publish it. Installed copies on the
`latest` channel pick it up within 4 hours (30 s after their next launch).

**Beta**

```sh
npm version 0.3.0-beta.1
EP_PRE_RELEASE=true npm run release   # uploads as a GitHub pre-release
git push --follow-tags
```

Only copies started with `initUpdater({ channel: 'beta', ... })` take pre-releases; they also
receive stable releases (`generateUpdatesFilesForAllChannels` writes `beta-mac.yml` for every
release). With the generic provider, upload `beta-mac.yml` along with the builds.

Never delete or replace the files of a published release: installed copies check the
`sha512` in `latest-mac.yml` against the zip they download.

## Keeping Electron current

Brewse is a browser, so Chromium security fixes matter more than for most Electron apps.

- Electron ships a stable release roughly every 8 weeks and patch releases (Chromium security
  fixes) about weekly. Watch https://releases.electronjs.org or the electron/electron releases feed.
- **Patch releases within the current major**: take them as they land, at least every two weeks,
  and immediately for releases that mention an in-the-wild exploit:
  ```sh
  npm i -D electron@^45     # latest 45.x
  ```
- **New majors**: move within a few weeks of release; Electron supports only the latest three
  majors. Read the breaking changes first:
  ```sh
  npm i -D electron@latest
  ```
- After any Electron update: `npm run typecheck`, `npm run selftest`, then `npm run dist:dir`
  and launch the packaged app (see below) before releasing. Check that
  `npx @electron/fuses read --app dist/mac-arm64/Brewse.app` still lists every fuse:
  a new Electron can add fuses that need a decision.
- Keep `electron-builder` and `electron-updater` current too (`npm i -D electron-builder@latest
  && npm i electron-updater@latest`).

## Verifying a build

```sh
APP=dist/mac-arm64/Brewse.app

codesign --verify --deep --strict --verbose=2 "$APP"   # signature intact
codesign -dv --verbose=4 "$APP" 2>&1 | grep -E 'Authority|TeamIdentifier|flags'  # Developer ID, runtime flag
spctl -a -vv -t exec "$APP"                             # "accepted, source=Notarized Developer ID"
xcrun stapler validate "$APP"                           # notarization ticket stapled
npx @electron/fuses read --app "$APP"                   # fuses as listed below
```

For the dmg: `spctl -a -vv -t open --context context:primary-signature dist/Brewse-*-arm64.dmg`.

Then launch it with a throwaway profile and check that the core starts:

```sh
"$APP/Contents/MacOS/Brewse" --headless --user-data=/tmp/brewse-check
# expect: [brewse-core] up (v<version>, headless); MCP at http://127.0.0.1:.../mcp
```

(The core writes `~/.brewse/endpoint.json`; restart your everyday Brewse afterwards so it
points at that one again, or run the check with `HOME` set to a temporary folder.)

## Fuses

Set in `electron-builder.yml` (`electronFuses`) and flipped at package time:

| Fuse | Value | Why |
|---|---|---|
| runAsNode | off | Nothing runs the Electron binary as plain Node: the core uses `utilityProcess.fork`, and the MCP launcher runs under the agent's own `node`. |
| enableCookieEncryption | on | Cookies encrypted with a key in the keychain, as Chrome does. One-way: turning it off later corrupts existing cookie stores. |
| enableNodeOptionsEnvironmentVariable | off | `NODE_OPTIONS` could inject code into a signed app. |
| enableNodeCliInspectArguments | off | `--inspect` could attach a debugger to a signed app. |
| enableEmbeddedAsarIntegrityValidation | on | `app.asar` is checked against the hash in the signed Info.plist. |
| onlyLoadAppFromAsar | on | Ignores an `app/` folder planted next to `app.asar`. |
| grantFileProtocolExtraPrivileges | **on (default)** | Turning it off stops `loadFile` from reading the UI inside `app.asar` (tested: `ERR_FILE_NOT_FOUND` for `out/renderer/index.html`). It can go off once the UI is served from a custom protocol (`protocol.handle('app', ...)`) instead of `file://`. |
| resetAdHocDarwinSignature | on | Re-signs ad hoc after flipping fuses so unsigned test builds still launch on Apple Silicon; real signing replaces it. |

## Known packaging issues

- **Bundled Claude Code binary is not used yet.** When no `claude` is found on the user's
  machine, the Agent SDK falls back to its bundled binary, but resolves it inside `app.asar`,
  and nothing can be spawned from there (`spawn ENOTDIR`). The binary is unpacked to
  `app.asar.unpacked/`; `findClaude()` in `src/core/agent/driver.ts` should fall back to that
  path (replace `app.asar` with `app.asar.unpacked` in the resolved path).
- **The MCP launcher cannot start a packaged Brewse.** `plugin/bin/brewse-mcp.mjs` is unpacked
  (`Brewse.app/Contents/Resources/app.asar.unpacked/plugin/bin/brewse-mcp.mjs`) and connects to
  a running Brewse fine, but when none is running it looks for `node_modules/.bin/electron`
  next to the sources. It needs to launch `Brewse.app/Contents/MacOS/Brewse --headless` (or
  `open -g -a Brewse --args --headless`) instead.
- **Default browser.** `Info.plist` declares http/https and HTML/XHTML/PDF, so Brewse can be
  picked as the default browser. Handling the links macOS then sends needs `open-url` /
  `open-file` handlers in the main process.
