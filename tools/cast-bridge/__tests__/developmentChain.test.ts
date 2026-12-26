import { X509Certificate } from 'node:crypto';
import {
    chmodSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadDevelopmentChain } from '../developmentChain.ts';

let state = '';

beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'cast-bridge-state-'));
});

afterEach(() => {
    vi.useRealTimers();
    rmSync(state, { force: true, recursive: true });
});

/**
 * Read a file's permission bits.
 * @param path - Path.
 * @returns The bits.
 */
function modeOf(path: string): number {
    return statSync(path).mode & 0o777;
}

describe('development chain', { timeout: 30_000 }, () => {
    test('builds root, intermediate and device, each good for its own part only', async () => {
        const chain = await loadDevelopmentChain(join(state, 'new', 'folder'));
        const root = new X509Certificate(readFileSync(chain.rootPath));
        const intermediate = new X509Certificate(
            chain.credentials.intermediate
        );
        const device = new X509Certificate(chain.credentials.certificate);

        expect(root.subject).toBe('CN=cast-bridge development root');
        expect(root.verify(root.publicKey)).toBe(true);
        expect(chain.rootFingerprint).toBe(root.fingerprint256);
        expect(intermediate.checkIssued(root)).toBe(true);
        expect(intermediate.verify(root.publicKey)).toBe(true);
        expect(device.checkIssued(intermediate)).toBe(true);
        expect(device.verify(intermediate.publicKey)).toBe(true);
        expect([root.ca, intermediate.ca, device.ca]).toEqual([
            true,
            true,
            false
        ]);
        expect(device.checkPrivateKey(chain.credentials.key)).toBe(true);
        expect(device.keyUsage).toEqual(['1.3.6.1.5.5.7.3.2']);

        for (const { publicKey } of [root, intermediate, device]) {
            expect(publicKey.asymmetricKeyType).toBe('rsa');
            expect(publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048);
        }
    });

    test('keeps no key but the one the bridge signs with', async () => {
        const { rootPath } = await loadDevelopmentChain(state);
        const folder = dirname(rootPath);
        const kept = [
            'device.key',
            'device.pem',
            'intermediate.pem',
            'openssl.cnf',
            'root.pem'
        ];

        expect(readdirSync(folder).sort()).toEqual(kept);

        // A chain made before issuers' keys were deleted.
        writeFileSync(join(folder, 'root.key'), 'x');
        writeFileSync(join(folder, 'intermediate.key'), 'x');
        await loadDevelopmentChain(state);
        expect(readdirSync(folder).sort()).toEqual(kept);
    });

    test('no key that could sign another device is ever where the chain is kept', async () => {
        const moved: (readonly string[])[] = [];

        await loadDevelopmentChain(state, 'openssl', async (from, to) => {
            moved.push(
                readdirSync(String(from)).filter((name) =>
                    name.endsWith('.key')
                )
            );
            await rename(from, to);
        });
        expect(moved).toEqual([['device.key']]);
    });

    test.skipIf(process.platform === 'win32')(
        'keeps the key for its owner, and tightens what was loosened',
        async () => {
            const { rootPath } = await loadDevelopmentChain(state);
            const folder = dirname(rootPath);
            const key = join(folder, 'device.key');

            expect(modeOf(key)).toBe(0o600);
            chmodSync(folder, 0o755);
            chmodSync(key, 0o644);
            await loadDevelopmentChain(state);
            expect(modeOf(folder)).toBe(0o700);
            expect(modeOf(key)).toBe(0o600);
        }
    );

    test('is made once and reused, also when two bridges start together', async () => {
        const [first, second] = await Promise.all([
            loadDevelopmentChain(state),
            loadDevelopmentChain(state)
        ]);
        const again = await loadDevelopmentChain(state, 'no-such-openssl');

        expect(second.rootFingerprint).toBe(first.rootFingerprint);
        expect(again.rootFingerprint).toBe(first.rootFingerprint);
        expect(again.credentials.certificate).toEqual(
            first.credentials.certificate
        );
        expect(readdirSync(state)).toEqual(['development-chain']);
    });

    test('takes the chain of a bridge that was faster, whose folder is in the way', async () => {
        let winner = '';
        const late = await loadDevelopmentChain(
            state,
            'openssl',
            async (from, to) => {
                winner = (await loadDevelopmentChain(state)).rootFingerprint;
                await rename(from, to);
            }
        );

        expect(late.rootFingerprint).toBe(winner);
        expect(readdirSync(state)).toEqual(['development-chain']);
    });

    test('says why when the chain cannot be put in place', async () => {
        await expect(
            loadDevelopmentChain(state, 'openssl', async () =>
                Promise.reject(new Error('no space left'))
            )
        ).rejects.toThrow('no space left');
        expect(readdirSync(state)).toEqual([]);
    });

    test('leaves nothing behind when it cannot be made', async () => {
        await expect(
            loadDevelopmentChain(state, 'no-such-openssl')
        ).rejects.toThrow('no-such-openssl');
        expect(readdirSync(state)).toEqual([]);
    });

    test('is refused, naming the folder, when it is damaged, mixed up or expired', async () => {
        const { rootPath } = await loadDevelopmentChain(state);
        const folder = dirname(rootPath);
        const device = readFileSync(join(folder, 'device.pem'));

        vi.useFakeTimers({ now: Date.now() + 4000 * 86_400_000 });
        await expect(loadDevelopmentChain(state)).rejects.toThrow('expired');
        vi.useRealTimers();
        writeFileSync(join(folder, 'device.pem'), readFileSync(rootPath));
        await expect(loadDevelopmentChain(state)).rejects.toThrow(folder);
        writeFileSync(join(folder, 'device.pem'), 'x');
        await expect(loadDevelopmentChain(state)).rejects.toThrow(
            'Delete that folder'
        );
        writeFileSync(join(folder, 'device.pem'), device);
        expect((await loadDevelopmentChain(state)).rootPath).toBe(rootPath);
    });
});
