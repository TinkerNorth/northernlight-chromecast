import eslint from '@eslint/js';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';
import { importX } from 'eslint-plugin-import-x';
import { jsdoc } from 'eslint-plugin-jsdoc';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import promise from 'eslint-plugin-promise';
import globals from 'globals';
import { configs as tsConfigs, parser as tsParser } from 'typescript-eslint';

const LAYER_ZONES = [
    {
        from: [
            './src/app',
            './src/cast',
            './src/probe',
            './src/stream',
            './src/ui',
            './src/main.ts',
            './src/probe.ts'
        ],
        message: 'src/domain must not import from outer layers.',
        target: './src/domain'
    },
    {
        from: [
            './src/app',
            './src/cast',
            './src/domain',
            './src/probe',
            './src/stream',
            './src/main.ts',
            './src/probe.ts'
        ],
        message: 'src/ui must not import from other application layers.',
        target: './src/ui'
    },
    {
        from: [
            './src/app',
            './src/probe',
            './src/stream',
            './src/ui',
            './src/main.ts',
            './src/probe.ts'
        ],
        message: 'src/cast may only import from src/cast and src/domain.',
        target: './src/cast'
    },
    {
        from: [
            './src/app',
            './src/cast',
            './src/stream',
            './src/ui',
            './src/main.ts',
            './src/probe.ts'
        ],
        message: 'src/probe may only import from src/probe and src/domain.',
        target: './src/probe'
    },
    {
        from: [
            './src/app',
            './src/cast',
            './src/probe',
            './src/ui',
            './src/main.ts',
            './src/probe.ts'
        ],
        message: 'src/stream may only import from src/stream and src/domain.',
        target: './src/stream'
    },
    {
        from: './src/domain/receiver*.ts',
        message:
            'The frame path must not import the receiver life cycle machine: it reports through its request callbacks and never dispatches.',
        target: './src/stream'
    },
    {
        from: ['./src/main.ts', './src/probe.ts'],
        message: 'src/app must not import composition roots.',
        target: './src/app'
    },
    {
        from: './src/probe.ts',
        message: 'src/main.ts must not import src/probe.ts.',
        target: './src/main.ts'
    },
    {
        from: ['./src/cast', './src/stream', './src/main.ts'],
        message: 'src/probe.ts must not import CAF, stream or src/main.ts.',
        target: './src/probe.ts'
    }
];

const NO_TOOLS_ZONE = {
    from: './tools',
    message:
        'Development tools must stay out of the shipped bundle: src may not import tools/.',
    target: './src'
};

const MODULE_BANNED_GLOBALS = [
    'atob',
    'btoa',
    'Buffer',
    'cancelAnimationFrame',
    'cast',
    'clearInterval',
    'clearTimeout',
    'CompressionStream',
    'crypto',
    'DecompressionStream',
    'document',
    'fetch',
    'globalThis',
    'history',
    'indexedDB',
    'localStorage',
    'location',
    'matchMedia',
    'navigator',
    'performance',
    'process',
    'requestAnimationFrame',
    'screen',
    'self',
    'sessionStorage',
    'setInterval',
    'setTimeout',
    'structuredClone',
    'TextDecoder',
    'TextEncoder',
    'window',
    'XMLHttpRequest'
];

const RESTRICTED_SYNTAX = [
    {
        message:
            'Anonymous class expressions are forbidden; declare a named top-level class or factory function.',
        selector: 'ClassExpression'
    },
    {
        message:
            'Inner class declarations inside functions are forbidden; move them to module scope.',
        selector:
            ':matches(FunctionDeclaration, FunctionExpression, ArrowFunctionExpression, MethodDefinition) ClassDeclaration'
    },
    {
        message:
            'Anonymous function expressions are forbidden; use a named function declaration or an arrow function.',
        selector:
            ':not(MethodDefinition, Property[method=true], Property[kind="get"], Property[kind="set"]) > FunctionExpression:not([id])'
    }
];

const SIZE_CAP_SKIPS = { skipBlankLines: true, skipComments: true };

export default [
    {
        ignores: [
            'dist/**',
            'coverage/**',
            'test-results/**',
            'playwright-report/**'
        ]
    },
    {
        linterOptions: {
            noInlineConfig: true,
            reportUnusedDisableDirectives: 'error'
        }
    },
    eslint.configs.recommended,
    jsdoc({ config: 'flat/recommended-typescript-error' }),
    ...tsConfigs.strictTypeChecked,
    ...tsConfigs.stylisticTypeChecked,
    promise.configs['flat/recommended'],
    importX.flatConfigs.recommended,
    importX.flatConfigs.typescript,
    eslintPluginPrettierRecommended,
    {
        settings: {
            'import-x/resolver-next': [
                createTypeScriptImportResolver({
                    alwaysTryTypes: true
                })
            ]
        }
    },
    {
        files: ['eslint.config.mjs'],
        ...tsConfigs.disableTypeChecked
    },
    {
        files: ['**/*.ts'],
        languageOptions: {
            globals: {
                ...globals.browser,
                ...globals.es2021
            },
            parser: tsParser,
            parserOptions: {
                projectService: true,
                tsconfigRootDir: import.meta.dirname
            }
        },
        rules: {
            '@typescript-eslint/consistent-type-assertions': [
                'error',
                { assertionStyle: 'never' }
            ],
            '@typescript-eslint/consistent-type-exports': 'error',
            '@typescript-eslint/consistent-type-imports': 'error',
            '@typescript-eslint/default-param-last': 'error',
            '@typescript-eslint/explicit-function-return-type': 'error',
            '@typescript-eslint/explicit-member-accessibility': 'error',
            '@typescript-eslint/method-signature-style': ['error', 'property'],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-import-type-side-effects': 'error',
            '@typescript-eslint/no-loop-func': 'error',
            '@typescript-eslint/no-shadow': 'error',
            '@typescript-eslint/no-unnecessary-qualifier': 'error',
            '@typescript-eslint/no-unnecessary-type-assertion': 'error',
            '@typescript-eslint/no-unused-expressions': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                { argsIgnorePattern: '^_' }
            ],
            '@typescript-eslint/no-useless-empty-export': 'error',
            '@typescript-eslint/prefer-readonly': 'error',
            '@typescript-eslint/promise-function-async': 'error',
            '@typescript-eslint/require-array-sort-compare': 'error',
            '@typescript-eslint/restrict-template-expressions': [
                'error',
                { allowBoolean: true, allowNumber: true }
            ],
            '@typescript-eslint/strict-boolean-expressions': [
                'error',
                {
                    allowAny: false,
                    allowNullableBoolean: false,
                    allowNullableEnum: false,
                    allowNullableNumber: false,
                    allowNullableObject: false,
                    allowNullableString: false,
                    allowNumber: false,
                    allowString: false
                }
            ],
            '@typescript-eslint/switch-exhaustiveness-check': 'error',
            'array-callback-return': 'error',
            curly: 'error',
            eqeqeq: ['error', 'always'],
            'import-x/first': 'error',
            'import-x/newline-after-import': 'error',
            'import-x/no-cycle': 'error',
            'import-x/no-mutable-exports': 'error',
            'import-x/no-self-import': 'error',
            'import-x/no-useless-path-segments': 'error',
            'import-x/order': 'error',
            'jsdoc/check-indentation': 'error',
            'jsdoc/check-syntax': 'error',
            'jsdoc/require-description': 'error',
            'jsdoc/require-hyphen-before-param-description': 'error',
            'logical-assignment-operators': ['error', 'always'],
            'no-console': 'error',
            'no-else-return': ['error', { allowElseIf: false }],
            'no-eval': 'error',
            'no-implicit-coercion': 'error',
            'no-lonely-if': 'error',
            'no-nested-ternary': 'error',
            'no-new': 'error',
            'no-param-reassign': 'error',
            'no-promise-executor-return': 'error',
            'no-return-assign': 'error',
            'no-self-compare': 'error',
            'no-sequences': 'error',
            'no-template-curly-in-string': 'error',
            'no-unmodified-loop-condition': 'error',
            'no-unneeded-ternary': ['error', { defaultAssignment: false }],
            'no-useless-call': 'error',
            'no-useless-computed-key': 'error',
            'no-useless-concat': 'error',
            'no-useless-rename': 'error',
            'no-useless-return': 'error',
            'object-shorthand': ['error', 'always'],
            'operator-assignment': ['error', 'always'],
            'prefer-exponentiation-operator': 'error',
            'prefer-object-spread': 'error',
            'promise/no-multiple-resolved': 'error',
            radix: 'error',
            yoda: 'error',
            'no-restricted-properties': [
                'error',
                {
                    message:
                        'Use textContent, createElement, replaceChildren or append instead of innerHTML.',
                    property: 'innerHTML'
                },
                {
                    message:
                        'Use textContent, createElement, replaceChildren or append instead of outerHTML.',
                    property: 'outerHTML'
                },
                {
                    message:
                        'Use createElement with append or replaceChildren instead of insertAdjacentHTML.',
                    property: 'insertAdjacentHTML'
                },
                {
                    message: 'Do not assign HTML strings to srcdoc.',
                    property: 'srcdoc'
                },
                {
                    message: 'Do not use document.write.',
                    object: 'document',
                    property: 'write'
                },
                {
                    message: 'Do not use document.writeln.',
                    object: 'document',
                    property: 'writeln'
                }
            ],
            'padding-line-between-statements': [
                'error',
                { blankLine: 'always', next: '*', prev: 'directive' },
                { blankLine: 'any', next: 'directive', prev: 'directive' },
                { blankLine: 'always', next: '*', prev: 'import' },
                { blankLine: 'any', next: 'import', prev: 'import' },
                {
                    blankLine: 'always',
                    next: ['const', 'let', 'var', 'export'],
                    prev: '*'
                },
                {
                    blankLine: 'always',
                    next: '*',
                    prev: ['const', 'let', 'var', 'export']
                },
                {
                    blankLine: 'any',
                    next: ['const', 'let', 'var', 'export'],
                    prev: ['const', 'let', 'var', 'export']
                },
                {
                    blankLine: 'always',
                    next: [
                        'if',
                        'class',
                        'for',
                        'do',
                        'while',
                        'switch',
                        'try'
                    ],
                    prev: '*'
                },
                {
                    blankLine: 'always',
                    next: '*',
                    prev: ['if', 'class', 'for', 'do', 'while', 'switch', 'try']
                },
                { blankLine: 'always', next: 'return', prev: '*' }
            ],
            'no-restricted-syntax': ['error', ...RESTRICTED_SYNTAX],
            'prefer-template': 'error',
            'promise/no-nesting': 'error',
            'promise/no-return-in-finally': 'error',
            'promise/prefer-await-to-callbacks': 'error',
            'promise/prefer-await-to-then': 'error',
            'sort-keys': [
                'error',
                'asc',
                { caseSensitive: false, minKeys: 2, natural: true }
            ],
            'sort-vars': 'error'
        }
    },
    {
        files: ['src/**/*.ts'],
        rules: {
            'import-x/no-restricted-paths': [
                'error',
                {
                    basePath: import.meta.dirname,
                    zones: [...LAYER_ZONES, NO_TOOLS_ZONE]
                }
            ]
        }
    },
    {
        files: ['tools/**/*.ts'],
        ignores: ['**/__tests__/**'],
        rules: {
            complexity: ['error', 15],
            'max-depth': ['error', 4],
            'max-lines': ['error', { max: 700, ...SIZE_CAP_SKIPS }],
            'max-lines-per-function': [
                'error',
                { max: 100, ...SIZE_CAP_SKIPS }
            ],
            'max-nested-callbacks': ['error', 3],
            'max-params': ['error', 6]
        }
    },
    {
        files: ['src/**/*.ts'],
        ignores: ['**/__tests__/**', 'src/test/**'],
        rules: {
            complexity: ['error', 15],
            'max-depth': ['error', 4],
            'max-lines': ['error', { max: 700, ...SIZE_CAP_SKIPS }],
            'max-lines-per-function': [
                'error',
                { max: 100, ...SIZE_CAP_SKIPS }
            ],
            'max-nested-callbacks': ['error', 3],
            'max-params': ['error', 6],
            'import-x/no-extraneous-dependencies': [
                'error',
                { devDependencies: false }
            ],
            'import-x/no-restricted-paths': [
                'error',
                {
                    basePath: import.meta.dirname,
                    zones: [
                        ...LAYER_ZONES,
                        NO_TOOLS_ZONE,
                        {
                            from: './src/test',
                            message:
                                'Runtime modules must not import from src/test.',
                            target: './src'
                        }
                    ]
                }
            ]
        }
    },
    {
        files: ['src/**/*.ts'],
        ignores: [
            '**/__tests__/**',
            'src/test/**',
            'src/main.ts',
            'src/probe.ts'
        ],
        rules: {
            'no-restricted-globals': ['error', ...MODULE_BANNED_GLOBALS]
        }
    },
    {
        files: [
            'src/**/__tests__/**/*.ts',
            'src/test/**/*.ts',
            'e2e/**/*.ts',
            'tools/**/__tests__/**/*.ts'
        ],
        rules: {
            'max-depth': ['error', 4],
            'max-lines': ['error', { max: 2500, ...SIZE_CAP_SKIPS }],
            'max-params': ['error', 6]
        }
    },
    {
        files: ['e2e/**/*.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                ...RESTRICTED_SYNTAX,
                {
                    message:
                        'Use deterministic Playwright waits (expect.poll, waitForFunction, toBeVisible) instead of waitForTimeout sleeps.',
                    selector:
                        'CallExpression[callee.property.name="waitForTimeout"]'
                }
            ]
        }
    },
    {
        files: ['src/main.ts'],
        rules: {
            'no-restricted-globals': [
                'error',
                'structuredClone',
                'process',
                'Buffer'
            ]
        }
    },
    {
        files: ['src/probe.ts'],
        rules: {
            'no-restricted-globals': [
                'error',
                'cast',
                'structuredClone',
                'process',
                'Buffer'
            ]
        }
    }
];
