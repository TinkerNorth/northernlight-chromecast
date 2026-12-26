import { describe, expect, it } from 'vitest';
import { dependencies, devDependencies, homepage } from '../../package.json';
import {
    STREAM_STALL_FAIL_AFTER_MS,
    STREAM_START_TIMEOUT_MS
} from '../domain/receiverState';
import { SENDER_GRACE_MS } from '../domain/senderPresence';
import { STREAM_STALL_AFTER_MS } from '../domain/streamLiveness';
import {
    findCastOsCssViolations,
    findColourLiterals,
    findWaitForTimeoutCalls,
    functionBodyText,
    inlineCodeSpans,
    isTypeOnlyModule,
    listRepoFiles,
    listRootFiles,
    listScriptTags,
    markdownSection,
    markdownTableRows,
    parseCspMeta,
    readRepoFile,
    stringUnionMembers
} from './architecture.helpers';

const HTML_PAGES = ['src/index.html', 'src/probe.html'] as const;

const SHARED_CSP_DIRECTIVES = [
    'default-src',
    'img-src',
    'base-uri',
    'form-action',
    'object-src'
] as const;

const CAF_ORIGIN = 'https://www.gstatic.com';

const WORKFLOWS = listRepoFiles('.github/workflows', (path) =>
    path.endsWith('.yml')
);

const RUNTIME_MODULES = listRepoFiles(
    'src',
    (path) =>
        path.endsWith('.ts') &&
        !path.includes('/__tests__/') &&
        !path.startsWith('src/test/')
);

/**
 * Read the CSP directive map of a page, failing loudly when it is missing.
 * @param page - Repository-relative HTML path.
 * @returns Directive map.
 */
function cspOf(page: string): ReadonlyMap<string, readonly string[]> {
    const csp = parseCspMeta(readRepoFile(page));

    expect(csp, `${page} has a CSP meta tag`).not.toBeNull();

    return csp ?? new Map();
}

/**
 * Extract the string literals of the coverage exclude list in vitest.config.ts.
 * @returns Exclude globs and paths relative to src.
 */
function coverageExcludes(): readonly string[] {
    const config = readRepoFile('vitest.config.ts');
    const block = /exclude:\s*\[([^\]]*)\]/u.exec(config)?.[1] ?? '';

    return [...block.matchAll(/'([^']+)'/gu)].map((match) => match[1] ?? '');
}

describe('architecture helpers detect what they claim to detect', () => {
    it('flags CastOS-unsafe CSS and accepts compositor-only CSS', () => {
        expect(
            findCastOsCssViolations(
                [
                    '.a { backdrop-filter: blur(4px); }',
                    '.b { filter: drop-shadow(0 1px 2px #000) blur(2px); }',
                    '.c { box-shadow: 0 2px 30px rgb(0 0 0 / 50%), 0 0 4px #000; }',
                    '.d { text-shadow: 0 0 2em #000; }',
                    '@keyframes grow { from { width: 0; } to { width: 10px; } }',
                    '.e { transition: opacity 1s, top 2s; }'
                ].join('\n')
            )
        ).toEqual([
            'backdrop-filter is forbidden',
            'filter blur is forbidden: drop-shadow(0 1px 2px #000) blur(2px)',
            'box-shadow blur 30px exceeds 24px',
            'text-shadow blur 2em exceeds 24px',
            '@keyframes grow animates width',
            '@keyframes grow animates width',
            'transition on top'
        ]);
        expect(
            findCastOsCssViolations(
                [
                    '/* backdrop-filter: blur(9px) in a comment is fine */',
                    '.a { box-shadow: 0 0 0 32px #fff, 0 8px 24px #000; }',
                    '.b { filter: drop-shadow(0 2px 8px #000); }',
                    '@keyframes fade { 0% { opacity: 0; transform: scale(0.9); } 100% { opacity: 1; } }',
                    '.c { transition: opacity 1.2s ease-out, transform 2s; }'
                ].join('\n')
            )
        ).toEqual([]);
    });

    it('finds colours written as literals and accepts tokens', () => {
        expect(
            findColourLiterals(
                [
                    '.a { color: #fff; margin: 0 }',
                    '.b { background: rgb(0 0 0 / 50%); }',
                    '.c { border: 1px solid hsl(200deg 10% 10%); }',
                    '.d { outline: 1px solid White; }',
                    '.e { --shade: #06081880; }'
                ].join('\n')
            )
        ).toEqual([
            'color: #fff',
            'background: rgb(0 0 0 / 50%)',
            'border: 1px solid hsl(200deg 10% 10%)',
            'outline: 1px solid White',
            '--shade: #06081880'
        ]);
        expect(
            findColourLiterals(
                [
                    '/* #fff in a comment is fine */',
                    '#screen { color: var(--dish-pad-face-green); }',
                    '.a { background: transparent; white-space: nowrap; }'
                ].join('\n')
            )
        ).toEqual([]);
    });

    it('recognises type-only modules and rejects modules with runtime code', () => {
        expect(
            isTypeOnlyModule(
                'types.ts',
                "import type { A } from './a';\nexport interface B { readonly a: A }\nexport type C = B | null;\nexport type { A };\n"
            )
        ).toBe(true);
        expect(
            isTypeOnlyModule(
                'mixed.ts',
                'export interface B { readonly a: number }\nexport const ZERO = 0;\n'
            )
        ).toBe(false);
        expect(isTypeOnlyModule('enum.ts', 'export enum E { A }\n')).toBe(
            false
        );
    });

    it('finds waitForTimeout calls but not comments or deterministic waits', () => {
        expect(
            findWaitForTimeoutCalls(
                'spec.ts',
                [
                    '// page.waitForTimeout(100) is banned',
                    'await page.waitForFunction(() => true);',
                    'await page.waitForTimeout(250);',
                    'await other.page.waitForTimeout(1);'
                ].join('\n')
            )
        ).toEqual([3, 4]);
    });

    it('parses CSP meta tags and markdown sections', () => {
        expect(
            parseCspMeta(
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:" />'
            )
        ).toEqual(
            new Map([
                ['default-src', ["'none'"]],
                ['img-src', ['data:']]
            ])
        );
        expect(parseCspMeta('<p>no policy</p>')).toBeNull();
        expect(
            markdownSection(
                '# T\n## A\none `x`\n### A1\ntwo\n## B\nthree',
                '## A'
            )
        ).toBe('one `x`\n### A1\ntwo');
        expect(markdownSection('# T', '## Missing')).toBe('');
        expect(inlineCodeSpans('a `b` c `d e`')).toEqual(['b', 'd e']);
    });

    it('reads function bodies, string unions and markdown table rows', () => {
        const module = [
            "export type Fruit = 'pear' | 'apple';",
            'export type Count = number | string;',
            'export function relay(): void {',
            '    send();',
            '}',
            'const other = (): void => { rt.dispatch(event); };'
        ].join('\n');

        expect(functionBodyText('m.ts', module, 'relay')).toBe(
            '{\n    send();\n}'
        );
        expect(functionBodyText('m.ts', module, 'other')).toBeNull();
        expect(stringUnionMembers('m.ts', module, 'Fruit')).toEqual([
            'apple',
            'pear'
        ]);
        expect(stringUnionMembers('m.ts', module, 'Count')).toEqual([]);
        expect(stringUnionMembers('m.ts', module, 'Missing')).toEqual([]);
        expect(
            markdownTableRows(
                'intro\n| A | B |\n| --- | ---: |\n| `x` | 1 |\n| y | 2 |\nend'
            )
        ).toEqual([
            ['`x`', '1'],
            ['y', '2']
        ]);
    });
});

describe('the hot path and the life cycle machine', () => {
    const STREAM_MODULES = RUNTIME_MODULES.filter((path) =>
        path.startsWith('src/stream/')
    );

    it.each(STREAM_MODULES)(
        '%s never imports the receiver life cycle machine',
        (module) => {
            expect(readRepoFile(module)).not.toMatch(
                /from '\.\.\/domain\/receiver/u
            );
        }
    );

    it('keeps the relays the frame path can call from dispatching', () => {
        const effects = readRepoFile('src/app/receiverStreamEffects.ts');
        const runtime = readRepoFile('src/app/receiverRuntime.ts');
        const relay = functionBodyText('effects.ts', effects, 'relayToOwner');
        const isCurrent = functionBodyText(
            'runtime.ts',
            runtime,
            'isCurrentGeneration'
        );

        expect(STREAM_MODULES.length).toBeGreaterThan(20);
        expect(relay).toContain('send(');
        expect(relay).not.toContain('dispatch');
        expect(isCurrent).toContain('rt.state');
        expect(isCurrent).not.toContain('dispatch');
    });

    it('keeps the life cycle machine free of ports, clocks and timers', () => {
        const machine = listRepoFiles(
            'src/domain',
            (path) =>
                /\/receiver[A-Za-z]*\.ts$/u.test(path) &&
                !path.includes('/__tests__/')
        );

        expect(machine).toHaveLength(5);

        for (const module of machine) {
            const text = readRepoFile(module);

            expect(text, module).not.toMatch(/\bawait\b|\basync\b/u);
            expect(text, module).not.toMatch(/Date\.now|performance\./u);
            expect(text, module).not.toMatch(/from '\.\.\//u);
        }
    });
});

describe('HTML pages and Content-Security-Policy', () => {
    it.each(HTML_PAGES)(
        '%s sets no-referrer, a CSP meta and no inline or eval script sources',
        (page) => {
            const html = readRepoFile(page);
            const csp = cspOf(page);
            const allSources = [...csp.values()].flat();

            expect(html).toContain(
                '<meta name="referrer" content="no-referrer" />'
            );
            expect(allSources).not.toContain("'unsafe-eval'");
            expect(csp.get('script-src') ?? []).not.toContain(
                "'unsafe-inline'"
            );
            expect(csp.get('default-src')).toEqual(["'none'"]);

            for (const attributes of listScriptTags(html)) {
                expect(attributes, `${page} script has a src`).toMatch(
                    /\bsrc="/u
                );
            }
        }
    );

    it('keeps the shared directives identical across both pages', () => {
        const receiver = cspOf('src/index.html');
        const probe = cspOf('src/probe.html');

        for (const directive of SHARED_CSP_DIRECTIVES) {
            expect(receiver.get(directive), directive).toEqual(
                probe.get(directive)
            );
        }
    });

    it('lets the probe page reach no other origin', () => {
        const probe = cspOf('src/probe.html');

        for (const [directive, sources] of probe) {
            for (const source of sources) {
                expect(
                    source,
                    `probe ${directive} allows only keywords or data:`
                ).toMatch(/^(?:'[a-z-]+'|data:)$/u);
            }
        }

        expect(readRepoFile('src/probe.html')).not.toMatch(/https?:\/\//u);
    });

    it('lets the receiver load scripts only from itself and the CAF origin', () => {
        const html = readRepoFile('src/index.html');
        const receiver = cspOf('src/index.html');

        expect(receiver.get('script-src')).toEqual(["'self'", CAF_ORIGIN]);

        const externalScripts = listScriptTags(html).filter((attributes) =>
            /\bsrc="https?:/u.test(attributes)
        );

        expect(externalScripts).toHaveLength(1);

        for (const attributes of externalScripts) {
            expect(attributes).toContain(`src="${CAF_ORIGIN}/`);
            expect(attributes).toContain('referrerpolicy="no-referrer"');
        }

        const httpsOrigins = [...receiver.values()]
            .flat()
            .filter((source) => source.startsWith('https:'));

        expect(new Set(httpsOrigins)).toEqual(new Set([CAF_ORIGIN]));
    });

    it('relaxes the probe CSP only for the Vite dev server', () => {
        const viteConfig = readRepoFile('vite.config.ts');

        expect(viteConfig).toContain("apply: 'serve'");
        expect(viteConfig).toContain("ctx.path.endsWith('/probe.html')");
    });
});

describe('CastOS-safe stylesheets and assets', () => {
    it.each(listRepoFiles('src', (path) => path.endsWith('.css')))(
        '%s avoids blur filters, large shadows and layout animations',
        (stylesheet) => {
            expect(findCastOsCssViolations(readRepoFile(stylesheet))).toEqual(
                []
            );
        }
    );

    it('takes every colour in src/css from the design tokens, which stay the generated file, but for the one they do not have yet', () => {
        const tokens = 'src/css/dish-tokens.css';
        const generated = readRepoFile(tokens);
        const literals = listRepoFiles('src/css', (path) => path !== tokens)
            .map(readRepoFile)
            .flatMap(findColourLiterals);

        // The black around a picture is the design's picture-ground: once the
        // copied file has that token, the stylesheet takes it from there.
        expect(literals).toEqual(
            generated.includes('--dish-picture-ground')
                ? []
                : ['background: #000']
        );
        expect(generated).toContain('Do not edit by hand.');
    });

    it('ships only accounted-for public files', () => {
        expect(listRepoFiles('src/public', () => true)).toEqual([
            'src/public/CNAME'
        ]);
        expect(readRepoFile('src/public/CNAME').trim()).toBe(
            new URL(homepage).host
        );
    });

    it('references every docs asset from the markdown docs', () => {
        const markdown = [
            ...listRootFiles((name) => name.endsWith('.md')),
            ...listRepoFiles('docs', (path) => path.endsWith('.md'))
        ]
            .map(readRepoFile)
            .join('\n');

        for (const asset of listRepoFiles(
            'docs',
            (path) => !path.endsWith('.md')
        )) {
            expect(markdown, asset).toContain(asset.replace('docs/', ''));
        }
    });
});

describe('type-only modules and coverage exclusions', () => {
    const excludes = coverageExcludes();
    const typeOnly = RUNTIME_MODULES.filter((path) =>
        isTypeOnlyModule(path, readRepoFile(path))
    );

    it('excludes from coverage exactly the type-only modules plus the two composition roots', () => {
        const excludedModules = excludes
            .filter((entry) => entry.endsWith('.ts'))
            .map((entry) => `src/${entry}`);

        expect(excludedModules.sort()).toEqual(
            [...typeOnly, 'src/main.ts', 'src/probe.ts'].sort()
        );
        expect(excludes).toEqual(
            expect.arrayContaining(['**/__tests__/**', 'test/**'])
        );
    });

    it('keeps the declared type modules free of runtime code', () => {
        expect(typeOnly).toEqual(
            expect.arrayContaining([
                'src/cast/types.ts',
                'src/probe/types.ts',
                'src/stream/types.ts'
            ])
        );
    });
});

describe('end-to-end specs', () => {
    it.each([
        ...listRepoFiles('e2e', (path) => path.endsWith('.ts')),
        ...listRepoFiles('tools', (path) => path.endsWith('.ts'))
    ])('%s never sleeps with waitForTimeout', (spec) => {
        expect(findWaitForTimeoutCalls(spec, readRepoFile(spec))).toEqual([]);
    });
});

describe('CI workflow contracts', () => {
    it.each(WORKFLOWS)(
        '%s declares permissions, installs without scripts and drops checkout credentials',
        (workflow) => {
            const text = readRepoFile(workflow);
            const checkouts = text.match(/uses: actions\/checkout@/gu) ?? [];
            const dropped = text.match(/persist-credentials: false/gu) ?? [];

            expect(text).toMatch(/^permissions:/mu);
            expect(text).not.toMatch(/\bnpm (?:install|i)\b/u);

            for (const install of text.match(/\bnpm ci\b.*$/gmu) ?? []) {
                expect(install).toContain('--ignore-scripts');
            }

            expect(dropped.length).toBe(checkouts.length);
        }
    );

    it.each(['ci.yml', 'release.yml'])(
        '%s lets Chrome start its sandbox before it runs the end-to-end tests',
        (workflow) => {
            const text = readRepoFile(`.github/workflows/${workflow}`);
            const allowed = text.indexOf(
                'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0'
            );

            expect(allowed).toBeGreaterThan(-1);
            expect(text.indexOf('npm run test:e2e')).toBeGreaterThan(allowed);
        }
    );

    it('releases and deploys the whole dist folder, the license files in it included', () => {
        const release = readRepoFile('.github/workflows/release.yml');

        expect(release).toMatch(
            /\(cd dist && zip -qrX "\.\.\/release-assets\/\$\{archive\}" \.\)/u
        );
        expect(release).toMatch(
            /uses: actions\/upload-pages-artifact@.*\n\s+with:\n\s+path: dist\n/u
        );
        expect(release).toMatch(/name: dist-bundle\n\s+path: dist\/\n/u);
    });

    it('has no way to run the Chrome of the stand-in without its sandbox', () => {
        for (const path of [
            ...WORKFLOWS,
            ...listRepoFiles('e2e', (name) => name.endsWith('.ts')),
            ...listRepoFiles('tools', (name) => name.endsWith('.ts'))
        ]) {
            expect(readRepoFile(path), path).not.toMatch(
                /no-sandbox|unsandboxed|chromiumSandbox: (?!true)/iu
            );
        }
    });

    it('runs the same helper-script and code gates in CI and in scripts/ci-local.sh', () => {
        const ci = readRepoFile('.github/workflows/ci.yml');
        const local = readRepoFile('scripts/ci-local.sh');
        const sharedGates = [
            'shellcheck scripts/*.sh .githooks/pre-commit',
            'ruff check scripts/check_*.py',
            'ruff format --check scripts/check_*.py',
            'mypy --strict --explicit-package-bases scripts/check_*.py',
            "unittest discover -s scripts -p '*_test.py'",
            'scripts/check_no_suppressions.py'
        ];

        for (const gate of sharedGates) {
            expect(ci, `ci.yml runs ${gate}`).toContain(gate);
            expect(local, `ci-local.sh runs ${gate}`).toContain(gate);
        }

        expect(ci).toContain(
            '--require-hashes -r scripts/requirements-lint.txt'
        );

        for (const script of [
            'format:check',
            'lint:code',
            'lint:ts',
            'lint:css',
            'test:coverage',
            'build',
            'test:e2e'
        ]) {
            expect(ci, `ci.yml runs npm run ${script}`).toContain(
                `npm run ${script}`
            );
            expect(local, `ci-local.sh runs npm run ${script}`).toContain(
                `npm run ${script}`
            );
        }
    });

    it('keeps every dependabot ecosystem on a cooldown', () => {
        const dependabot = readRepoFile('.github/dependabot.yml');
        const ecosystems = dependabot.match(/package-ecosystem:/gu) ?? [];
        const cooldowns = dependabot.match(/cooldown:\n\s+default-days: 7/gu);

        expect(ecosystems.length).toBeGreaterThan(0);
        expect(cooldowns?.length).toBe(ecosystems.length);
    });
});

describe('documentation agrees with the code', () => {
    it('lists exactly the devDependencies and lint tools in THIRD_PARTY.md', () => {
        const thirdParty = readRepoFile('THIRD_PARTY.md');
        const firstColumn = (section: string): readonly string[] =>
            markdownSection(thirdParty, section)
                .split('\n')
                .map((line) => /^\|\s*`([^`]+)`/u.exec(line)?.[1])
                .filter((name): name is string => name !== undefined)
                .sort();
        const pythonPins = readRepoFile('scripts/requirements-lint.txt')
            .split('\n')
            .map((line) => /^([a-z][a-z0-9-]*)==/iu.exec(line)?.[1])
            .filter((name): name is string => name !== undefined)
            .sort();

        expect(Object.keys(dependencies)).toEqual([]);
        expect(thirdParty).toContain('**zero runtime npm dependencies**');
        expect(
            firstColumn('### Direct Development Dependencies (`package.json`)')
        ).toEqual(Object.keys(devDependencies).sort());
        expect(
            firstColumn(
                '### Python Helper-Script Lint Tools (`scripts/requirements-lint.txt`)'
            )
        ).toEqual(pythonPins);
    });

    it('names every runtime module in the ARCHITECTURE.md directory layout', () => {
        const layout = markdownSection(
            readRepoFile('docs/ARCHITECTURE.md'),
            '## Directory Layout'
        );

        for (const module of RUNTIME_MODULES) {
            const name = module.slice(module.lastIndexOf('/') + 1);

            expect(layout, `${module} is documented`).toContain(` ${name} `);
        }
    });

    it('backs every enforced gate listed in ARCHITECTURE.md with real config', () => {
        const gates = markdownSection(
            readRepoFile('docs/ARCHITECTURE.md'),
            '### Enforced Gates'
        );
        const configs = [
            'eslint.config.mjs',
            'tsconfig.base.json',
            'vitest.config.ts',
            '.github/workflows/ci.yml',
            'scripts/check_no_suppressions.py'
        ]
            .map(readRepoFile)
            .join('\n');
        const listed = gates
            .split('\n')
            .map((line) => /^- `([^`]+)`/u.exec(line)?.[1])
            .filter((name): name is string => name !== undefined);

        expect(listed.length).toBeGreaterThan(10);

        for (const gate of listed) {
            expect(configs, `${gate} is configured`).toContain(gate);
        }
    });

    it('documents the schedule exactly as the machines define it', () => {
        const rows = markdownTableRows(
            markdownSection(
                readRepoFile('docs/ARCHITECTURE.md'),
                '### The Schedule'
            )
        ).map(([name, value]) => [name, Number(value)]);

        expect(rows).toEqual([
            ['`SENDER_GRACE_MS`', SENDER_GRACE_MS],
            ['`STREAM_START_TIMEOUT_MS`', STREAM_START_TIMEOUT_MS],
            ['`STREAM_STALL_AFTER_MS`', STREAM_STALL_AFTER_MS],
            ['`STREAM_STALL_FAIL_AFTER_MS`', STREAM_STALL_FAIL_AFTER_MS]
        ]);
    });

    it('documents every ERROR code and stream failure reason the protocol defines', () => {
        const protocol = readRepoFile('src/domain/protocol.ts');
        const firstCells = (markdown: string): readonly string[] =>
            markdownTableRows(markdown)
                .map(([cell]) => (cell ?? '').replace(/`/gu, ''))
                .sort();
        const readme = readRepoFile('README.md');
        const codeTable = readme.slice(
            readme.indexOf('| `code`'),
            readme.indexOf('A stream never waits forever.')
        );

        expect(firstCells(codeTable)).toEqual(
            stringUnionMembers('protocol.ts', protocol, 'ErrorCode')
        );
        expect(
            firstCells(
                markdownSection(
                    readRepoFile('docs/ARCHITECTURE.md'),
                    '### Stream Stages and Failures'
                )
            )
        ).toEqual(
            stringUnionMembers('protocol.ts', protocol, 'StreamFailureReason')
        );
        expect(
            stringUnionMembers('protocol.ts', protocol, 'ErrorCode').length
        ).toBeGreaterThan(5);
    });

    it('matches the documented Chrome 90 build floor', () => {
        const viteConfig = readRepoFile('vite.config.ts');
        const appConfig = readRepoFile('tsconfig.app.json');

        expect(viteConfig).toContain("target: 'chrome90'");
        expect(viteConfig).toContain("cssTarget: 'chrome90'");
        expect(appConfig).toContain('"ES2021"');
        expect(appConfig).not.toContain('"node"');
    });

    it('keeps the em dash out of docs, sources and scripts', () => {
        const files = [
            ...listRootFiles((name) =>
                /\.(?:md|ts|mjs|yaml|yml|toml)$/u.test(name)
            ),
            ...listRepoFiles('docs', (path) => path.endsWith('.md')),
            ...listRepoFiles('src', (path) => /\.(?:ts|html|css)$/u.test(path)),
            ...listRepoFiles('e2e', (path) => path.endsWith('.ts')),
            ...listRepoFiles('tools', (path) => path.endsWith('.ts')),
            ...listRepoFiles('scripts', (path) =>
                /\.(?:py|sh|txt)$/u.test(path)
            ),
            ...WORKFLOWS
        ];
        const emDash = String.fromCodePoint(0x2014);

        for (const file of files) {
            expect(readRepoFile(file).includes(emDash), file).toBe(false);
        }
    });
});
