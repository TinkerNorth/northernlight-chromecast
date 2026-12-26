# Third-Party Software and Attributions

This project is licensed under the GNU General Public License v2.0 or later ([`LICENSE.md`](LICENSE.md)).

## Runtime Dependencies

The pages ship with **zero runtime npm dependencies** (`dependencies: {}`).

| Component                                                | Source                                                                                                    | License                                               |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Google Cast Application Framework (CAF) Web Receiver SDK | Loaded at runtime from `https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js` | Google Cast SDK Additional Developer Terms of Service |

The SDK is loaded by the receiver page only; the probe page loads nothing from other origins.

## Files Copied from the Dish Design System

| File                      | Source                                                       | License           |
| ------------------------- | ------------------------------------------------------------ | ----------------- |
| `src/css/dish-tokens.css` | `tokens/dist/web/dish-tokens.css` in TinkerNorth/dish-design | LGPL-3.0-or-later |

It is a generated file, copied byte for byte. Replace it with a newer copy; never edit it here.

One colour is not in it yet: the black around a picture, named once in `src/css/screen.css` (`.streamStage`). It is the design's `picture-ground` role. When a newer copy brings `--dish-picture-ground`, the stylesheet takes it from there, and `src/__tests__/architecture.test.ts` fails until it does.

That file is LGPL-3.0-or-later and this project is GPL-2.0-or-later; the two go together under version 3 of the GPL or later, so a build that contains the file is distributed on those terms.

The texts of version 3 are in [`COPYING.GPL3`](COPYING.GPL3) and [`COPYING.LGPL3`](COPYING.LGPL3). Every build carries them in `dist/` as `COPYING.GPL3.txt` and `COPYING.LGPL3.txt`, next to this project's own license (`LICENSE.txt`) and `NOTICES.txt`, which names the source and repeats the license and copyright lines of the token file's header. The hosted pages and the release archive are that folder.

## Development, Build, and Security Tooling

A verified CycloneDX Software Bill of Materials (`dish-chromecast-<version>.cdx.json`) is published with every tagged GitHub Release and documents the full build, test and verification toolchain alongside the zero runtime npm dependencies and external Google CAF v3 SDK. GitHub Actions security tooling includes OSV-Scanner, Gitleaks and CodeQL.

### Direct Development Dependencies (`package.json`)

`src/__tests__/architecture.test.ts` keeps this table in 1:1 agreement with `devDependencies`.

| Package                             | Role                                              | License      |
| ----------------------------------- | ------------------------------------------------- | ------------ |
| `@eslint/js`                        | Core ESLint JavaScript rule presets               | MIT          |
| `@playwright/test`                  | Real-Chromium end-to-end test runner              | Apache-2.0   |
| `@types/chromecast-caf-receiver`    | TypeScript definitions for the Cast CAF v3 SDK    | MIT          |
| `@types/node`                       | TypeScript definitions for Node.js APIs           | MIT          |
| `@vitest/coverage-v8`               | V8 code coverage provider for Vitest              | MIT          |
| `eslint`                            | JavaScript and TypeScript static linter           | MIT          |
| `eslint-config-prettier`            | Disables ESLint rules that conflict with Prettier | MIT          |
| `eslint-import-resolver-typescript` | TypeScript path resolver for `import-x`           | ISC          |
| `eslint-plugin-import-x`            | Import ordering, layer zones and cycle detection  | MIT          |
| `eslint-plugin-jsdoc`               | JSDoc syntax and completeness enforcement         | BSD-3-Clause |
| `eslint-plugin-prettier`            | Runs Prettier formatting checks inside ESLint     | MIT          |
| `eslint-plugin-promise`             | Best-practice linting for Promises                | ISC          |
| `globals`                           | Browser and ES global identifier sets for ESLint  | MIT          |
| `happy-dom`                         | Lightweight DOM for unit tests                    | MIT          |
| `prettier`                          | Opinionated code formatter                        | MIT          |
| `stylelint`                         | CSS linter                                        | MIT          |
| `stylelint-config-standard`         | Standard Stylelint rule set                       | MIT          |
| `typescript`                        | Strict type checker                               | Apache-2.0   |
| `typescript-eslint`                 | TypeScript parser and rules for ESLint            | MIT          |
| `vite`                              | Production bundler and dev server                 | MIT          |
| `vitest`                            | Unit test runner                                  | MIT          |

### Python Helper-Script Lint Tools (`scripts/requirements-lint.txt`)

Installed by CI with `pip --require-hashes`; never shipped.

| Package             | Role                             | License |
| ------------------- | -------------------------------- | ------- |
| `ruff`              | Python linter and formatter      | MIT     |
| `mypy`              | Static type checker (`--strict`) | MIT     |
| `mypy-extensions`   | mypy runtime dependency          | MIT     |
| `typing-extensions` | mypy runtime dependency          | PSF-2.0 |
| `pathspec`          | mypy runtime dependency          | MPL-2.0 |
| `librt`             | mypy compiled-runtime dependency | MIT     |
| `ast-serialize`     | mypy compiled-runtime dependency | MIT     |
