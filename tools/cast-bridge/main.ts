import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { assertBuiltDistExists } from '../../e2e/support/distFiles.ts';
import { instanceName } from './advertisement.ts';
import { DEFAULT_TIMING, startBridge } from './bridge.ts';
import { createCertificate } from './certificate.ts';
import { createPageOpener } from './chromeBrowser.ts';
import { loadDevelopmentChain } from './developmentChain.ts';
import { openMulticastSocket } from './multicastSocket.ts';
import {
    ANY_ADDRESS,
    findPrimaryAddress,
    listAddresses,
    SOMEWHERE_ELSE
} from './network.ts';
import {
    chooseInterfaces,
    defaultStateDir,
    describeListening,
    parseOptions,
    USAGE,
    type BridgeOptions
} from './options.ts';

/** The Cast application id of the receiver (README.md). */
const APP_ID = '504F4E7F';
const DIST_DIR = join(import.meta.dirname, '..', '..', 'dist');

/**
 * Write one line for the person at the terminal.
 * @param text - Line.
 */
function print(text: string): void {
    process.stdout.write(`${text}\n`);
}

/**
 * Start the bridge and keep it running until Ctrl+C or SIGTERM.
 * @param options - Command line options.
 */
async function run(options: BridgeOptions): Promise<void> {
    assertBuiltDistExists(DIST_DIR);

    const interfaces = chooseInterfaces(
        options,
        listAddresses(),
        options.lan
            ? await findPrimaryAddress(SOMEWHERE_ELSE, ANY_ADDRESS)
            : null
    );
    const chain = await loadDevelopmentChain(
        options.stateDir ??
            defaultStateDir(process.env['XDG_STATE_HOME'], homedir())
    );
    const bridge = await startBridge(options, {
        appId: APP_ID,
        certificate: await createCertificate(
            options.identity.id,
            interfaces.map(({ address }) => address)
        ),
        credentials: chain.credentials,
        distDir: DIST_DIR,
        interfaces,
        log: (text) => {
            print(`${new Date().toISOString().slice(11, 23)} ${text}`);
        },
        openAppPage: createPageOpener(options.browser, options.headless),
        openSocket: openMulticastSocket,
        timing: DEFAULT_TIMING
    });
    let stopping = false;
    const stop = (): void => {
        if (!stopping) {
            stopping = true;
            void bridge.close();
        }
    };

    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    print(
        [
            `"${options.identity.name}" stands in for a Cast device. It is not one: it proves`,
            'itself with development credentials, and shows what a desktop Chrome does, not a TV.',
            ...describeListening(interfaces, bridge.castPort),
            `  mDNS     ${options.mdns ? instanceName(options.identity).join('.') : 'off'}`,
            `  App id   ${APP_ID}`,
            `  Status   ${bridge.statusUrl}`,
            `  Root     ${chain.rootPath}`,
            `           SHA-256 ${chain.rootFingerprint}`,
            '           A sender under development can be told to trust this root; no genuine sender does.',
            'Press Ctrl+C to stop.'
        ].join('\n')
    );
}

try {
    const options = parseOptions(process.argv.slice(2), hostname());

    if (options.help) {
        print(USAGE);
    } else {
        await run(options);
    }
} catch (error) {
    process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
}
