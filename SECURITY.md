# Security Policy

## Supported Versions

Security fixes are provided for the latest tagged release on `main`.

| Version              | Supported |
| -------------------- | --------- |
| Latest `0.x` release | Yes       |
| Older releases       | No        |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for suspected security vulnerabilities.

Instead, report vulnerabilities privately through either:

1. **GitHub Private Vulnerability Reporting**: [Report a vulnerability](https://github.com/TinkerNorth/dish-chromecast/security/advisories/new)
2. **Email**: `security@tinkernorth.com`

Include as much detail as possible:

- Affected version or commit SHA
- Clear reproduction steps or proof of concept
- Potential impact (for example script injection on the receiver origin, the probe page sending a report or a visitor somewhere other than a private LAN address, or a Cast message that crashes or hijacks the receiver)
- Suggested remediation, if known

### Response Expectations

- **Acknowledgement**: within 72 hours
- **Triage and assessment**: within 7 days
- **Coordinated disclosure**: we work with reporters to ship a patched release and publish an advisory before public disclosure.

## Runtime Security Architecture

- **Canonical private-IPv4 report address allowlist**: The probe page delivers its report only to canonical plain `http://<private-ipv4>[:port]/result` URLs on a private or loopback IPv4 address (`10/8`, `127/8`, `172.16/12`, `192.168/16`), with an optional non-zero port (`1`–`65535`), exact path `/result`, and no credentials (including empty userinfo such as `http://@`), query, fragment, backslashes or non-canonical IP forms (such as octal, hexadecimal, integer or shorthand addresses). Any other `report` value is refused and the results stay on screen.
- **LAN-scoped threat model for `probe.html` navigation**: Because a page served over HTTPS cannot `fetch` plaintext LAN HTTP, `probe.html` delivers its report via a single top-level `location.replace` navigation to the validated private/loopback `/result` URL. An untrusted link carrying a `report` query parameter could trigger a `GET /result?device=...&f=...&d=...` navigation to a LAN or loopback host reachable from the device; `probe.html` holds no credentials, cookies or session state, enforces `Referrer-Policy: no-referrer`, and is intended for operator-initiated Cast capability measurement on a trusted local network.
- **Content Security Policy and referrer isolation**: Both `index.html` and `probe.html` ship `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `object-src 'none'`) and `<meta name="referrer" content="no-referrer">`. `probe.html` permits only `'self'` scripts, `'self'` styles, same-origin connections (`connect-src 'self'`), and a `data:` favicon (`img-src data:`). `index.html` permits `'self'` and `https://www.gstatic.com` scripts (loaded with `referrerpolicy="no-referrer"`), `'self' 'unsafe-inline'` styles (required by the CAF SDK), a `data:` favicon (`img-src data:`), and `'self'`, `https://www.gstatic.com`, and local Cast WebSocket endpoints (`ws:`/`wss:` on `localhost` and `127.0.0.1`) for `connect-src`.
- **Strict message validation and bounded probe waiters**: Messages on `urn:x-cast:com.tinkernorth.dish` must be plain JSON objects with own properties, a known `type` and a well-formed optional `requestId`; empty CAF sender IDs are ignored so replies never broadcast. Overlapping `PROBE` requests share one cancellable run, and pending waiters are capped (`MAX_PROBE_WAITERS = 16`, answering `ERROR` once the cap is reached).
- **What a sender on the network can and cannot do**: Any device that can reach the Cast device can connect to the app and start a stream when none is active. While one is active, only the sender that started it may answer it, change it, read its metrics, probe the device or close the receiver (`not-owner` otherwise). A start that shows no picture ends after 12 seconds, however often it is repeated meanwhile, and a failure stays on the TV for 30 seconds before the receiver closes. Both are there so that a sender that hangs or breaks does not leave the TV on a line, and after either the next sender that starts is taken. They do not stop a device that means to hold the TV: it can start again after every failure, and launch the receiver again when it closes. No rule in a receiver can prevent that, because every device that can reach a Cast device may launch an app on it and start a stream. An owner that keeps showing a picture can only be stopped by the platform: stopping the app from a Cast app or the device's own controls is outside this protocol, and the Cast platform lets anyone on the network do it (not verified here on Cast hardware). A stream that is taken cancels a running probe, so a probe started earlier cannot hold up the picture.
- **No HTML sinks**: Every DOM update uses `textContent`, `createElement`, `replaceChildren` and `append`; ESLint's `no-restricted-properties` bans `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `srcdoc`, `document.write` and `document.writeln`.
- **Bounded lifetime and cleanup**: The receiver closes at once when a stream ends cleanly, 30 seconds after one failed, whoever is connected, and only a new stream calls that off. Without a stream it closes when its last sender leaves on purpose, 30 seconds after the last one vanished, or on `SHUTDOWN`/`pagehide`, cancelling any in-flight probe and unsubscribing all CAF listeners.

## Development Tool

`npm run cast-bridge` (`tools/cast-bridge/`) is never part of the shipped pages. What it opens, and for whom:

- **This computer only by default**: The CASTV2 port, the page server and the status page listen on `127.0.0.1`. mDNS shares UDP port 5353 of the whole computer, but a datagram whose source is not a loopback address is dropped unread and answers go out on loopback only.
- **The network only when asked**: `--lan` or `--interface` opens the CASTV2 port and mDNS on those interfaces, and mDNS reads only datagrams from their own networks. Use them only on a network you trust. Anyone there can then launch the receiver on that computer and stream to it, and can keep others out, for example by holding all 32 connections or by filling the page's queue from many of them. The limits below bound what the tool allocates, not who gets a turn. The page server and the status page stay on `127.0.0.1`; the status page answers only to its own loopback names.
- **A sandboxed Chrome**: The receiver decodes what a sender streams, so Chrome always runs with its sandbox and an empty profile. There is no option to turn the sandbox off, and CI runs it the same way.
- **Hostile input**: Malformed input is dropped, and what a peer can make the bridge open, keep, send or print is bounded. The numbers are in `tools/cast-bridge/limits.ts`; those of the CASTV2 frame and the mDNS packet, which their protocols set, are in `frames.ts` and `dns.ts`:
    - 32 connections, those still in their TLS handshake included, and a dropped one after 15 seconds of silence. A message is at most 64 KiB, an mDNS packet 9,000 bytes with 64 questions.
    - 8 virtual connections for each connection, to the platform and the app together. Its first to each is always given, whatever others ask; all beyond those share a limit of 64, so there are at most 128. A `CONNECT` past that is answered with `CLOSE`. With ids at their longest they take below 128 KiB.
    - 8 launches that wait for each connection, by the same rule: its first always, 64 beyond those in all, at most 96 and below 128 KiB. A `LAUNCH` past that is answered with `LAUNCH_ERROR`.
    - One browser. A `LAUNCH` that finds the one before it still closing waits for it, and is answered with `LAUNCH_ERROR` if the receiver has not started 20 seconds after it came. A `STOP` meanwhile takes it back, and no browser opens for it.
    - 128 characters of printable ASCII, without the space, for a source id, a destination id or a namespace, checked before one is kept, passed on or logged. A request id is a whole number up to 2^53 - 1. An availability request is answered for 32 apps.
    - 1 MiB that waits for a sender, which is dropped once more does.
    - 1 MiB from senders that waits for the page. Past it the connection with the most waiting is dropped and its messages thrown away, those of connections that are gone first. A sender that spreads its bytes over many connections can still make one that has more waiting the heaviest. 2 MiB may wait in all, and a page that lets them fill up is closed. Senders cannot cause that: what else waits is one list of the senders that are left, at most 96 names and 28 KiB, one message half written, below 129 KiB, the 64 KiB a socket takes, and two short messages of the tool's own. `limits.ts` holds the arithmetic.
    - What a sender writes to the app is passed on as the text it came as, and the page reads it. Text that is not JSON is dropped. Nothing is written again on the way, so no depth of nesting can end the tool.
    - What a peer can cause is counted on the status page by kind. In any second at most one line of a kind is logged, or ten where ordinary use causes them too, such as connections that come and go. A line repeats at most 48 characters of an id, has its control characters written out and is at most 500 characters long after that.
- **Development credentials**: It answers device authentication with a chain it made itself. The keys that signed the chain are deleted as soon as it is made, also from a chain an earlier version left; only the device's own key stays in the state folder, readable by its owner only. No key is ever printed. No genuine sender trusts the root, and no released sender may.

## Automated Security Controls

This repository enforces automated supply-chain, static and runtime security practices on every pull request, push to `main`, weekly schedule and release tag:

- **Zero runtime npm dependencies**: The pages ship with `dependencies: {}` and use only browser APIs; ESLint's `import-x/no-extraneous-dependencies` prevents `devDependencies` from being imported by runtime `src/`.
- **Lifecycle-script-free installs**: All CI and release workflows install dependencies with `npm ci --ignore-scripts`.
- **No third-party requests**: The probe page loads nothing from other origins. The receiver page loads only the official Google Cast CAF v3 Web Receiver SDK over `https://`.
- **Action SHA pinning**: All GitHub Actions references are pinned to 40-character commit SHAs and validated by `scripts/check-action-pins.sh`.
- **Zero lint, type and coverage suppressions**: ESLint disables inline configuration (`linterOptions.noInlineConfig: true`) and bans type assertions (`@typescript-eslint/consistent-type-assertions`), Stylelint enforces `--report-needless-disables`, and `scripts/check_no_suppressions.py` rejects `eslint-disable`, inline `/* eslint ... */` rule disables, `stylelint-disable`, `prettier-ignore`, `shellcheck disable`, `gitleaks:allow`, `v8 ignore`, `c8 ignore`, `istanbul ignore`, `@ts-expect-error`, `@ts-ignore`, `@ts-nocheck`, `as any`, `as unknown as`, `<any>`, `noqa`, `type: ignore`, `pyright: ignore`, `mypy: ignore-errors` and `mypy: disable-error-code` across source, tests, scripts, hooks, configs and workflows.
- **Static analysis**: GitHub CodeQL across `javascript-typescript`, `python` and `actions` using the `security-and-quality` query suite (which includes `security-extended`).
- **Dependency scanning**: OSV-Scanner against `package-lock.json`, GitHub Dependency Review blocking high-severity additions in pull requests, and weekly Dependabot updates.
- **Expiring allowlist policy**: Temporary vulnerability exceptions in `.security/allowlist.yaml` must name an owner, a justification and an expiry date at most 90 days out, enforced in CI.
- **Secret scanning**: Gitleaks scans the full git history on every CI run and release.
- **Release integrity**: Tagged releases resolve the tag to an immutable commit SHA checked out by every downstream job, run isolated Playwright Chromium E2E verification against the packaged `dist/` artifact before deploying GitHub Pages or publishing, validate a non-empty version-matched CycloneDX SBOM (`dish-chromecast-<version>.cdx.json`) and `SHA256SUMS.txt`, and publish atomically with `gh release create --draft --verify-tag` (refusing to overwrite already-published releases).
