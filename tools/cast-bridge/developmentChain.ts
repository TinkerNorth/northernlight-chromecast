import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import {
    access,
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    rename,
    rm,
    writeFile
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { DeviceCredentials } from './deviceAuth.ts';

const runFile = promisify(execFile);

const CHAIN_FOLDER = 'development-chain';
const VALID_DAYS = '3650';
const OWNER_ONLY_FILE = 0o600;
const OWNER_ONLY_FOLDER = 0o700;

const ROOT = 'root';
const INTERMEDIATE = 'intermediate';
const DEVICE = 'device';

/** What each certificate may be used for, as in the chain of a real device. */
const OPENSSL_CONFIG = `[req]
distinguished_name = name
prompt = no
[name]
CN = cast-bridge
[${ROOT}]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[${INTERMEDIATE}]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[${DEVICE}]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = clientAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
`;

/** The stand-in's own credentials, and the root a development build may trust. */
export interface DevelopmentChain {
    readonly credentials: DeviceCredentials;
    readonly rootFingerprint: string;
    readonly rootPath: string;
}

/**
 * Tell whether a file or folder exists.
 * @param path - Path.
 * @returns True when it does.
 */
async function exists(path: string): Promise<boolean> {
    try {
        await access(path);

        return true;
    } catch {
        return false;
    }
}

/**
 * Make a key and the certificate of one link of the chain.
 * @param folder - Folder to write to.
 * @param name - The link, which is also its extension section.
 * @param issuer - The link that signs it, or null for the root.
 * @param openssl - The openssl program.
 */
async function makeLink(
    folder: string,
    name: string,
    issuer: string | null,
    openssl: string
): Promise<void> {
    const file = (extension: string, link = name): string =>
        join(folder, `${link}.${extension}`);
    const config = join(folder, 'openssl.cnf');
    const request = [
        'req',
        '-config',
        config,
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-subj',
        `/CN=cast-bridge development ${name}`,
        '-keyout',
        file('key')
    ];

    if (issuer === null) {
        await runFile(openssl, [
            ...request,
            '-x509',
            '-days',
            VALID_DAYS,
            '-extensions',
            name,
            '-out',
            file('pem')
        ]);
    } else {
        await runFile(openssl, [...request, '-new', '-out', file('csr')]);
        await runFile(openssl, [
            'x509',
            '-req',
            '-sha256',
            '-in',
            file('csr'),
            '-CA',
            file('pem', issuer),
            '-CAkey',
            file('key', issuer),
            '-set_serial',
            `0x01${randomBytes(15).toString('hex')}`,
            '-days',
            VALID_DAYS,
            '-extfile',
            config,
            '-extensions',
            name,
            '-out',
            file('pem')
        ]);
        await rm(file('csr'));
    }

    await chmod(file('key'), OWNER_ONLY_FILE);
}

/**
 * Delete the keys that could sign more certificates: once the chain is made
 * nothing needs them, and whoever read them could sign another device.
 * @param folder - Folder of the chain.
 */
async function removeIssuerKeys(folder: string): Promise<void> {
    for (const name of [ROOT, INTERMEDIATE]) {
        await rm(join(folder, `${name}.key`), { force: true });
    }
}

/**
 * Move a finished chain to its place, unless another bridge that started at the
 * same time was faster: then its chain is the one.
 * @param folder - Folder of the finished chain.
 * @param chainFolder - Where the chain goes.
 * @param move - Renames the finished folder.
 */
async function putInPlace(
    folder: string,
    chainFolder: string,
    move: typeof rename
): Promise<void> {
    try {
        await move(folder, chainFolder);
    } catch (error) {
        // A folder never replaces one that holds something, on any system.
        if (!(await exists(chainFolder))) {
            throw error;
        }
    }
}

/**
 * Make the whole chain, and put it in place only once it is complete.
 * @param stateFolder - State folder of the bridge.
 * @param chainFolder - Where the chain goes.
 * @param openssl - The openssl program.
 * @param move - Renames the finished folder.
 */
async function makeChain(
    stateFolder: string,
    chainFolder: string,
    openssl: string,
    move: typeof rename
): Promise<void> {
    await mkdir(stateFolder, { mode: OWNER_ONLY_FOLDER, recursive: true });

    // mkdtemp makes a folder only its owner can enter.
    const folder = await mkdtemp(join(stateFolder, 'making-'));

    try {
        await writeFile(join(folder, 'openssl.cnf'), OPENSSL_CONFIG);
        await makeLink(folder, ROOT, null, openssl);
        await makeLink(folder, INTERMEDIATE, ROOT, openssl);
        await makeLink(folder, DEVICE, INTERMEDIATE, openssl);
        await removeIssuerKeys(folder);

        await putInPlace(folder, chainFolder, move);
    } finally {
        await rm(folder, { force: true, recursive: true });
    }
}

/**
 * Read a chain and check that it holds.
 * @param folder - Folder of the chain.
 * @returns The chain, or why it cannot be used.
 */
async function readChain(folder: string): Promise<DevelopmentChain | string> {
    const readCertificate = async (name: string): Promise<X509Certificate> =>
        new X509Certificate(await readFile(join(folder, `${name}.pem`)));

    try {
        await chmod(folder, OWNER_ONLY_FOLDER);

        await chmod(join(folder, `${DEVICE}.key`), OWNER_ONLY_FILE);
        // Chains made by an earlier version still hold them.
        await removeIssuerKeys(folder);

        const root = await readCertificate(ROOT);
        const intermediate = await readCertificate(INTERMEDIATE);
        const device = await readCertificate(DEVICE);
        const key = createPrivateKey(
            await readFile(join(folder, `${DEVICE}.key`))
        );

        if (
            !intermediate.verify(root.publicKey) ||
            !device.verify(intermediate.publicKey) ||
            !device.checkPrivateKey(key)
        ) {
            return 'Its certificates do not belong together.';
        }

        return [root, intermediate, device].every(
            ({ validToDate }) => validToDate.getTime() > Date.now()
        )
            ? {
                  credentials: {
                      certificate: device.raw,
                      intermediate: intermediate.raw,
                      key
                  },
                  rootFingerprint: root.fingerprint256,
                  rootPath: join(folder, `${ROOT}.pem`)
              }
            : 'It has expired.';
    } catch (error) {
        return String(error);
    }
}

/**
 * Load the development chain from the state folder, or make it the first
 * time. Nobody trusts its root unless a sender under development is told to.
 * @param stateFolder - State folder of the bridge.
 * @param openssl - The openssl program.
 * @param move - Renames a finished chain to its place.
 * @returns The credentials and where the root certificate is.
 */
export async function loadDevelopmentChain(
    stateFolder: string,
    openssl = 'openssl',
    move = rename
): Promise<DevelopmentChain> {
    const folder = join(stateFolder, CHAIN_FOLDER);

    if (!(await exists(folder))) {
        await makeChain(stateFolder, folder, openssl, move);
    }

    const chain = await readChain(folder);

    if (typeof chain === 'string') {
        throw new Error(
            `Cannot use the development credentials in ${folder}. Delete that folder to have new ones made. ${chain}`
        );
    }

    return chain;
}
