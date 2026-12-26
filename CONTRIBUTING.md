# Contributing to the Dish Cast Receiver

Thank you for your interest in contributing. This repository follows TinkerNorth engineering standards: small pure modules, immutable data, dependency injection, zero suppressions, tests instead of comments, and transparent supply-chain practices.

## Prerequisites

- **Node.js 24+** (matching `.nvmrc`)
- **Python 3.12+** with **PyYAML** (`python3 -m pip install pyyaml` or your OS package, required by `scripts/security-allowlist.py`) for the repository's consistency, suppression and security helper scripts
- **Playwright Chromium** (installed with `npx playwright install chromium` for the end-to-end tests)
- Optional local security scanners: `osv-scanner` and `gitleaks`

## Local Setup

```sh
git clone https://github.com/TinkerNorth/dish-chromecast.git
cd dish-chromecast
npm ci
npm run hooks:install
```

Installing the git hooks sets `core.hooksPath=.githooks`, which runs Prettier, ESLint, split TypeScript checks, Stylelint, the action-pin lint, the allowlist expiry check, the zero-suppression check, `CHANGELOG.md` validation and (when `gitleaks` is installed) a staged secret scan on every commit.

## Coding Standards

- **Immutability by default**: Keep messages, reports and state deeply frozen (`Object.freeze` / `deepFreeze`). Never mutate a message a sender delivered.
- **One-way layering, no circular imports**: Pure logic lives in `src/domain/`, device probes in `src/probe/`, the CAF adapter in `src/cast/`, DOM output in `src/ui/` and wiring in `src/app/`. ESLint enforces these boundaries with `import-x/no-restricted-paths` (including inside unit tests and forbidding runtime imports from `src/test/`), `import-x/no-extraneous-dependencies` blocks `devDependencies` from runtime `src/`, and `import-x/no-cycle` rejects circular imports. See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
- **No globals, no HTML sinks, no casts, no suppressions**: Pass the browser scope and ports in through factories instead of reading globals inside modules; ESLint's `no-restricted-globals` bans browser, Cast and Node globals outside the composition roots (`src/main.ts`, `src/probe.ts`). Build DOM only with `textContent`, `createElement`, `replaceChildren` and `append`; ESLint's `no-restricted-properties` bans `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `srcdoc`, `document.write` and `document.writeln`. Type assertions (`as ...`, other than `as const`) are banned by `@typescript-eslint/consistent-type-assertions`. Inline ESLint directives are disabled (`linterOptions.noInlineConfig: true`), Stylelint enforces `--report-needless-disables` and camelCase selectors, and `scripts/check_no_suppressions.py` rejects `eslint-disable`, inline `/* eslint ... */` rule disables, `stylelint-disable`, `prettier-ignore`, `shellcheck disable`, `gitleaks:allow`, `v8 ignore`, `c8 ignore`, `istanbul ignore`, `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `as any`, `as unknown as`, `<any>`, `noqa`, `type: ignore`, `pyright: ignore`, `mypy: ignore-errors` and `mypy: disable-error-code`.
- **Strict booleans, size and complexity caps**: `strict-boolean-expressions` runs with every `allow*` option off, so `0`, `''` and nullable values are compared explicitly. Runtime modules stay under `complexity` 15, `max-depth` 4, `max-lines` 700, `max-lines-per-function` 100, `max-nested-callbacks` 3 and `max-params` 6 (line caps count code only, not blank lines or comments). Split the module or extract a helper instead of raising a cap. The full list is under [Enforced Gates](docs/ARCHITECTURE.md#enforced-gates).
- **Fuzz untrusted input**: Every parser of sender JSON or DataChannel bytes has a fixed-seed fuzz suite (`*.fuzz.test.ts`) driven by the Mulberry32 generator in `src/test/prng.ts`. Extend it when you add a parser or a field, and turn any failure it finds into a deterministic regression test.
- **Chrome 90 floor & split TypeScript configs**: Vite targets Chrome 90 for both JavaScript and CSS (`target: 'chrome90'`, `cssTarget: 'chrome90'`). TypeScript checking is split across `tsconfig.app.json` (ES2021 browser code without `@types/node`), `tsconfig.test.json` (unit tests with Node types) and `tsconfig.node.json` (Playwright E2E, `tools/` and config files on ES2021 + Node), all extending `tsconfig.base.json` (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, `erasableSyntaxOnly`). Feature-detect every post-Chrome-90 DOM API; the probe's `ProbeScope` type marks those as optional.
- **Tests instead of comments**: Express invariants and edge cases as unit and end-to-end tests. Keep JSDoc accurate on declared functions, as `eslint-plugin-jsdoc` (`flat/recommended-typescript-error`) enforces.
- **Coverage**: Vitest V8 coverage must stay at **100% statements, branches, functions and lines** across all modules underneath the minimal entry-point composition roots (`src/main.ts` and `src/probe.ts`), while those two entry points are verified end-to-end by Playwright Chromium against `dist/`. `tools/` has the same thresholds in `vitest.tools.config.ts`, below its entry point and the module that starts Chrome. On Windows, open the repository through an upper-case drive letter (`D:\...`, not `d:\...`): Vitest miscounts branches when the working directory's drive letter is lower case.

## Verification Commands

| Command                                                                                        | Purpose                                                                                                                                      |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run format`                                                                               | Format all supported files with Prettier                                                                                                     |
| `npm run lint`                                                                                 | Run Prettier check, ESLint (`--max-warnings=0`), split `tsc` (`app`, `test`, `node`) and Stylelint                                           |
| `npm run test`                                                                                 | Run the Vitest unit tests                                                                                                                    |
| `npm run test:coverage`                                                                        | Run Vitest with the V8 coverage report and the 100% thresholds                                                                               |
| `npm run build`                                                                                | Build the receiver and probe pages into `dist/`, with the license texts and notices                                                          |
| `npm run check`                                                                                | Run `lint`, `test:coverage` and `build`                                                                                                      |
| `npm run test:e2e`                                                                             | Run the Playwright Chromium end-to-end tests against `dist/`                                                                                 |
| `python3 -m unittest discover -s scripts -p '*_test.py' -v`                                    | Run the helper script unit tests                                                                                                             |
| `sh scripts/ci-local.sh --quick`                                                               | Fast local CI parity without the end-to-end tests or external scanners                                                                       |
| `python3 -m pip install --only-binary :all: --require-hashes -r scripts/requirements-lint.txt` | Install the hash-pinned `ruff` and `mypy` used to lint the helper scripts                                                                    |
| `sh scripts/ci-local.sh --allow-missing`                                                       | Full local CI parity (warns if `shellcheck`, `ruff`, `mypy`, `osv-scanner` or `gitleaks` are absent; requires PyYAML for allowlist checking) |

## Touching the State Machine

The receiver's life cycle is a pure, total reducer in `src/domain/` (see [Capturing the Life Cycle](docs/ARCHITECTURE.md#capturing-the-life-cycle-the-reducer-fsm)).

1. **Name the state.** What changes over time goes into `ReceiverState`, what can happen becomes a `ReceiverEvent`, and what must be done becomes a `ReceiverEffect`. All three are plain data.
2. **Write the pure core first.** Add the transition to the reducer with its test, named for the behaviour it pins, asserting the next state and the ordered effects. It must be green before any wiring exists.
3. **Keep the transition pure.** No port, no clock, no timer inside the reducer. If you need one, you are writing a coordinator: return an effect and let `src/app/receiverEffects.ts` run it. A timer effect carries its delay and the event it raises, so the schedule stays on the machine.
4. **Derive, do not push.** The status line, the screen, `STATUS` and the Cast application state are projections in `src/domain/receiverView.ts`. Do not write to the screen or send a status from an effect.
5. **Wire it once** in `src/app/receiver.ts` or its effect modules, and keep the totality test green: every event must be defined in every state.

## Touching the Hot Path

The frame path runs per video frame, per audio packet or per DataChannel message and must never block or pile up garbage (see [The Hot Path](docs/ARCHITECTURE.md#the-hot-path)). If you are changing the DataChannel handlers, reassembly, the decoder path, presentation, the renderers or the audio pipeline:

- No `await`, no timer and no logging per frame. Drop the unit and count it instead of retrying or waiting.
- No call back into the receiver per frame. A session speaks through `onRendering` (once), `onHealth` (on a change) and the rate-limited `onKeyframeRequest`. Nothing on the frame path dispatches a state machine event, and `src/stream` may not import `src/domain/receiver*.ts`.
- No new per-frame or per-packet counter, allocation or clock read without its case made in the pull request. Reuse what the session already keeps.
- Every wait has a bound, and the bound is a cold one-shot timer the life cycle machine arms.
- Both rules are enforced, not hoped for: `src/stream/__tests__/framePath.laws.test.ts` fails when a frame calls back into the receiver or touches a timer. Run it after a change here and extend it when you add a session type.

## Touching the Wire Protocol

The Dish Cast namespace is a contract with the senders (`satellite-cast`). Its one description is the [Custom Cast protocol](README.md#custom-cast-protocol) table. What goes over the data channels of `webcodecs-dc` is in [Writing a `webcodecs-dc` sender](docs/WEBCODECS_DC.md), and a test holds that page against the code.

- Changes are additive: a new optional field or a new message type an older sender ignores. Never rename or remove a field a shipped sender reads.
- `protocol` in `STATUS` (`PROTOCOL_VERSION` in `src/domain/protocol.ts`) is the version of this protocol. It rises by one in every release that adds something a sender could need to detect, and never otherwise. A sender reads a missing `protocol` as `0`: `version` is only real on released builds, so it cannot serve for this.
- Read the sender's code before assuming what it tolerates or sends, and name what you found in the test. A sender showing a static screen sends no video frames at all, for example.
- Mark the entry `[wire-coordinated]` in `CHANGELOG.md` and land the sender side in the same release cycle.

## Security and Supply-Chain Rules

- **Pinned GitHub Actions**: Every `uses:` entry in `.github/workflows/*.yml` must be pinned to a 40-character commit SHA followed by `# vX.Y.Z` (enforced by `scripts/check-action-pins.sh`).
- **Shared security workflow**: `.github/workflows/_security.yml` and the scripts it runs (`scripts/check-action-pins.sh`, `scripts/security-allowlist.py`, `scripts/osv-scan.sh`) are byte-identical copies of the ones in TinkerNorth/satellite. Sync them with `cp`; never edit them here.
- **Vulnerability allowlist**: Never add unreviewed vulnerability ignores. A temporary exception in `.security/allowlist.yaml` needs all four fields (`cve`, a specific `reason`, `owner` and `expires` at most 90 days out), maintainer review and a linked tracking issue.
- **Secret hygiene**: Never commit tokens, API keys, real LAN addresses of your network or personal hostnames. Use documentation addresses and synthetic fixtures. Gitleaks scans the full history on every pull request, push and release.

## Developing a Sender Without Cast Hardware

`npm run cast-bridge` starts a stand-in Cast device on your computer. A sender finds it over mDNS, connects with CASTV2 over TLS, launches the receiver and streams to it, and the receiver runs in a desktop Chrome.

```sh
npm run build
npm run cast-bridge -- --name "Test TV"
```

- It serves the built `dist/`, so build again after a change. It needs `openssl` on the path and Google Chrome, or `--browser chromium` for the one Playwright downloads.
- It listens on port 8009 of loopback and advertises `_googlecast._tcp.local` there, so only programs on your computer find it. mDNS needs UDP port 5353 of the whole computer, so questions from the network do reach the bridge; it drops every datagram that does not come from a loopback address before it reads it, and answers on loopback only. For a sender on another device, `--lan` adds the network your computer is connected to, and `--interface <name or address>` (repeatable, not together with `--lan`) names the interfaces exactly. It then also reads questions that come from those interfaces' own networks, and from nowhere else. Anyone on that network can then launch the receiver on your computer, and the bridge says so when it starts. `--help` lists every option.
- Chrome opens when a sender sends `LAUNCH` and closes on `STOP`, or when the receiver closes itself. It always runs in its sandbox: where Linux denies ordinary processes the user namespaces that needs, as Ubuntu 24.04 does, Chrome may not start until you allow them. `--headless` hides it.
- `http://127.0.0.1:8010/status` answers with JSON: the device, its connections, the running app, the last `STATUS` the receiver sent, and under `media` what the page plays. `video` has the element's size and its `getVideoPlaybackQuality()` totals. `audio` has `flowing` (sound packets arrived in the last half second) and `audible` (they were not silence), for sound that comes over a WebRTC track; sound over a DataChannel is not measured.
- Messages the bridge drops are counted by kind on the status page, under `counts`, and logged in the terminal with the reason: at most one line of each kind a second, which says how many it stands for. Control characters in what a sender chose are written out, such as `\u{1b}`. Malformed mDNS datagrams are counted under `mdns`. What one sender may ask of the bridge is limited, far above what a real one needs; [`SECURITY.md`](SECURITY.md) has the numbers.

What it is not:

- **Not a Cast device.** It answers a device authentication challenge as a device does, but with development credentials: a chain of its own, made once and kept in `~/.local/state/dish-cast-bridge/development-chain` (`XDG_STATE_HOME` or `--state-dir` moves it). Nobody trusts that chain unless a development build of a sender is told to trust its root, `root.pem` in that folder; the bridge prints the path and the SHA-256 fingerprint when it starts. A genuine sender that insists on authentication refuses the bridge. Never let a released sender trust this root: whoever has the key in that folder can pose as this device to it. The keys that signed the chain are deleted once it is made, so nobody can sign another device with them. Delete the folder to have a new chain made.
- **Not a TV.** Decoding, frame pacing, codecs, autoplay and memory are those of a desktop Chrome. A stream that works here still needs a test on [Cast hardware](#testing-on-cast-hardware).
- **Not a whole platform.** It knows one app, answers `INVALID_REQUEST` to volume and media commands, and has no groups or idle screen. The CAF in the page is the stand-in from `e2e/support/cafStub.ts`, not Google's.
- **Not shipped.** Nothing in `src/` may import `tools/`, and it is no part of `dist/`.

## Testing on Cast Hardware

1. The probe page needs no Cast registration: open `https://dish-cast.tinkernorth.com/probe.html` on the device with any Cast sender that can load a web page, and pass a `report` address on your PC to collect the report (see the README).
2. The receiver needs a Custom Receiver application in the [Google Cast SDK Developer Console](https://cast.google.com/publish/) pointing at its HTTPS URL, and either the device's serial number registered as a test device or the application published.
3. Open `chrome://inspect/#devices` in Chrome on the same network while a page runs to read its console and DOM on the device.

## Pull Requests

1. Fork the repository and create a branch from `main`.
2. Add or update unit and end-to-end tests covering your change.
3. Add a brief note under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md) for user-facing changes.
4. Run `sh scripts/ci-local.sh --allow-missing` and check that every step passes before opening your pull request.

## Cutting a Release (Maintainers)

1. Move the entries from `## [Unreleased]` into `## [X.Y.Z] - YYYY-MM-DD` in `CHANGELOG.md` and merge to `main`.
2. Check that `python3 scripts/check_version_consistency.py --tag X.Y.Z` passes.
3. Create and push an annotated tag:
    ```sh
    git tag -a X.Y.Z -m "Release X.Y.Z"
    git push origin X.Y.Z
    ```
4. `.github/workflows/release.yml` runs the security gates, resolves the tag to an immutable commit SHA, runs every check on the version-stamped build, runs isolated Playwright Chromium E2E verification against `dist/`, deploys `dist/` to GitHub Pages and publishes the GitHub Release with the archive, the verified CycloneDX SBOM and `SHA256SUMS.txt`.

## Custom Domain (Maintainers)

The pages are served over HTTPS at `https://dish-cast.tinkernorth.com/` via GitHub Pages (`src/public/CNAME` is copied into `dist/CNAME` on every build so deployments keep the custom domain). To change the domain later:

1. Update the DNS `CNAME` record for the new host pointing to `tinkernorth.github.io`.
2. Update `src/public/CNAME` with the new host name.
3. Update the custom domain in the repository's Pages settings and verify Enforce HTTPS is enabled once the certificate is issued.
4. Update the receiver URL of the Cast application in the Google Cast SDK Developer Console, and the `homepage` in `package.json`.
