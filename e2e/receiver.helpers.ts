import { expect, test, type Page } from '@playwright/test';
import { DISH_NAMESPACE } from '../src/domain/protocol';
import { SECTION_NAMES } from '../src/domain/report';
import {
    attachPageGuards,
    CAF_SDK_URL,
    CAF_STUB,
    readReportSections,
    startServer,
    type PageGuards,
    type TestServer
} from './support/server';

export const CAF_MAX_MESSAGE_BYTES = 65_536;

export interface ExpectedCapabilities {
    readonly capabilities: SentMessage | undefined;
    readonly requestId: string;
    readonly senderId: string;
}

export interface ListenerCounts {
    readonly custom: number;
    readonly system: number;
}

export interface BroadcastMessage {
    readonly message: Readonly<Record<string, unknown>>;
    readonly namespace: string;
}

export interface SentMessage {
    readonly message: Readonly<Record<string, unknown>>;
    readonly namespace: string;
    readonly senderId: string;
}

export interface TestCast {
    readonly applicationStates: () => string[];
    readonly broadcasts: () => BroadcastMessage[];
    readonly deliver: (
        namespace: string,
        senderId: string,
        data: unknown
    ) => void;
    readonly emit: (
        type: string,
        fields: Readonly<Record<string, unknown>>
    ) => void;
    readonly listenerAddedAfterStart: () => boolean;
    readonly listenerCounts: () => ListenerCounts;
    readonly sent: () => SentMessage[];
    readonly setSenders: (ids: string[]) => void;
    readonly started: () => unknown;
    readonly stops: () => number;
}

declare global {
    interface Window {
        __testCast?: TestCast;
    }
}

let server: TestServer | undefined;

/**
 * Return the started test server, throwing if beforeAll did not complete.
 * @returns The running test server.
 */
export function activeServer(): TestServer {
    if (server === undefined) {
        throw new Error('Test server was not started');
    }

    return server;
}

/**
 * Verify that a capability report contains every expected section with ok: true.
 * @param report - Capability report from a CAPABILITIES message.
 */
export function assertAllSectionsOk(report: unknown): void {
    const sections = readReportSections(report);

    expect(sections).not.toBeNull();

    if (sections === null) {
        return;
    }

    expect(Object.keys(sections).sort()).toEqual([...SECTION_NAMES].sort());
    expect(
        Object.entries(sections)
            .filter(([, outcome]) => !outcome.ok)
            .map(([name, outcome]) => `${name}: ${String(outcome.error)}`)
    ).toEqual([]);
}

/**
 * Register beforeAll/afterAll hooks in the calling spec file that start the
 * dist/ test server once for the file and close it afterwards.
 */
export function useReceiverServer(): void {
    test.beforeAll(async () => {
        server = await startServer();
    });

    test.afterAll(async () => {
        if (server !== undefined) {
            await server.close();
            server = undefined;
        }
    });
}

/**
 * Open the built receiver with the CAF stub in place of Google's script and
 * attach page guards allowing only the stubbed CAF SDK origin.
 * @param page - Playwright page.
 * @returns Page guards attached before navigation.
 */
export async function openReceiver(page: Page): Promise<PageGuards> {
    const { baseUrl } = activeServer();
    const guards = attachPageGuards(page, baseUrl, [CAF_SDK_URL]);
    let cafRequested = false;

    await page.route(CAF_SDK_URL, async (route) => {
        cafRequested = true;
        expect(route.request().headers()['referer']).toBeUndefined();
        await route.fulfill({
            body: CAF_STUB,
            contentType: 'application/javascript'
        });
    });
    await page.goto(`${baseUrl}/index.html`);
    await page.waitForFunction(
        () =>
            window.__testCast !== undefined &&
            window.__testCast.started() !== null
    );
    expect(cafRequested).toBe(true);

    return guards;
}

/**
 * Expect the receiver to have asked Cast to close it, once, with no picture
 * left on its stage.
 * @param page - Playwright page.
 */
export async function expectClosed(page: Page): Promise<void> {
    await expect(page.locator('#streamStage')).toBeHidden();
    await expect
        .poll(async () => page.evaluate(() => window.__testCast?.stops()))
        .toBe(1);
}

/**
 * Read what the receiver sent so far.
 * @param page - Playwright page.
 * @returns The sent messages.
 */
export async function sentMessages(page: Page): Promise<SentMessage[]> {
    return page.evaluate(() => window.__testCast?.sent() ?? []);
}

/**
 * Deliver one Dish Cast message to the receiver.
 * @param page - Playwright page.
 * @param senderId - Cast sender id.
 * @param message - Message payload.
 */
export async function deliver(
    page: Page,
    senderId: string,
    message: Readonly<Record<string, unknown>>
): Promise<void> {
    await page.evaluate(
        ({ data, id, namespace }) => {
            window.__testCast?.deliver(namespace, id, data);
        },
        { data: message, id: senderId, namespace: DISH_NAMESPACE }
    );
}

/**
 * Wait for the receiver's reply to one request.
 * @param page - Playwright page.
 * @param requestId - Correlation id of the request.
 * @returns The reply.
 */
export async function replyTo(
    page: Page,
    requestId: string
): Promise<SentMessage> {
    const find = async (): Promise<SentMessage | undefined> =>
        (await sentMessages(page)).find(
            (entry) => entry.message['requestId'] === requestId
        );

    await expect
        .poll(async () => (await find()) !== undefined, { timeout: 10_000 })
        .toBe(true);

    const reply = await find();

    if (reply === undefined) {
        throw new Error(`No reply to ${requestId}`);
    }

    return reply;
}
