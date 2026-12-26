import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

/** A TLS key and its self-signed certificate, both PEM. */
export interface Certificate {
    readonly cert: string;
    readonly key: string;
}

/**
 * Make a self-signed certificate with the system's openssl, as Cast devices
 * make their own. It names every address the stand-in listens on, so a client
 * that trusts this certificate can validate the connection. The files live in
 * a private directory for a moment only.
 * @param commonName - Subject of the certificate.
 * @param addresses - IPv4 addresses to name next to 127.0.0.1 and localhost.
 * @param openssl - The openssl program.
 * @returns Key and certificate.
 */
export async function createCertificate(
    commonName: string,
    addresses: readonly string[] = [],
    openssl = 'openssl'
): Promise<Certificate> {
    const directory = await mkdtemp(join(tmpdir(), 'cast-bridge-'));
    const certPath = join(directory, 'cert.pem');
    const keyPath = join(directory, 'key.pem');
    const names = [
        'DNS:localhost',
        ...new Set(['127.0.0.1', ...addresses].map((ip) => `IP:${ip}`))
    ];

    try {
        await runFile(openssl, [
            'req',
            '-x509',
            '-newkey',
            'rsa:2048',
            '-nodes',
            '-days',
            '2',
            '-subj',
            `/CN=${commonName}`,
            '-addext',
            `subjectAltName=${names.join(',')}`,
            '-keyout',
            keyPath,
            '-out',
            certPath
        ]);

        return {
            cert: await readFile(certPath, 'utf8'),
            key: await readFile(keyPath, 'utf8')
        };
    } finally {
        await rm(directory, { force: true, recursive: true });
    }
}
