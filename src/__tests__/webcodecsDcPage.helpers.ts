import {
    inlineCodeSpans,
    markdownSection,
    markdownTableRows,
    readRepoFile
} from './architecture.helpers';

export const PAGE = readRepoFile('docs/WEBCODECS_DC.md');

/** One row of a table that lays a message out. */
export interface Field {
    readonly at: number;
    readonly name: string;
    readonly type: string;
    readonly value: string;
}

/** One message of the example, and what the page writes beside its bytes. */
export interface ExampleMessage {
    readonly bytes: Uint8Array;
    readonly parts: readonly {
        readonly length: number;
        readonly note: string;
    }[];
}

const SIZES: ReadonlyMap<string, number> = new Map([
    ['bytes', 0],
    ['f64', 8],
    ['u16', 2],
    ['u32', 4],
    ['u8', 1]
]);

/**
 * Read bytes written as pairs of hexadecimal digits.
 * @param text - The pairs, with a blank between two of them.
 * @returns The bytes.
 */
function readHex(text: string): readonly number[] {
    return text.split(' ').map((pair) => Number.parseInt(pair, 16));
}

/**
 * Read the numbers in a text, such as `4,171,800`.
 * @param text - Text of the page.
 * @returns The numbers in order.
 */
export function numbersIn(text: string): readonly number[] {
    return [...text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/gu)].map(([digits]) =>
        Number(digits.replaceAll(',', ''))
    );
}

/**
 * Read the table of a section of the page.
 * @param heading - The heading above it.
 * @returns Its rows.
 */
export function readTable(heading: string): readonly (readonly string[])[] {
    const rows = markdownTableRows(markdownSection(PAGE, heading));

    if (rows.length === 0) {
        throw new Error(`The page has no table under ${heading}`);
    }

    return rows;
}

/**
 * Tell how many bytes a field takes.
 * @param type - Its type on the page, such as `u32` or `4 × u8`.
 * @returns The size, or NaN for a type the page does not explain.
 */
export function sizeOf(type: string): number {
    const [unit = '', count = '1'] = type.split(' × ').reverse();

    return Number(count) * (SIZES.get(unit) ?? Number.NaN);
}

/**
 * Read a table that lays a message out.
 * @param heading - The heading above it.
 * @returns Its fields.
 */
export function readLayout(heading: string): readonly Field[] {
    return readTable(heading).map(
        ([at = '', name = '', type = '', value = '']) => ({
            at: Number(at),
            name: name.replaceAll('`', ''),
            type,
            value
        })
    );
}

/**
 * Write a message by the layout on the page alone.
 * @param fields - The layout.
 * @param values - What its fields say; one left out is 0.
 * @param payload - What follows the header.
 * @returns The message.
 */
export function layOut(
    fields: readonly Field[],
    values: Readonly<Record<string, number>>,
    payload: readonly number[] = []
): Uint8Array {
    const header = fields.reduce((sum, { type }) => sum + sizeOf(type), 0);
    const message = new Uint8Array(header + payload.length);
    const view = new DataView(message.buffer);

    message.set(payload, header);

    for (const { at, name, type, value } of fields) {
        const number = values[name] ?? 0;

        if (name === 'magic') {
            message.set(readHex(inlineCodeSpans(value)[0] ?? ''), at);
        } else if (type === 'u8') {
            view.setUint8(at, number);
        } else if (type === 'u16') {
            view.setUint16(at, number, true);
        } else if (type === 'u32') {
            view.setUint32(at, number, true);
        } else if (type === 'f64') {
            view.setFloat64(at, number, true);
        }
    }

    return message;
}

/**
 * Read which messages the page says are ignored.
 * @param heading - The heading of their kind.
 * @returns What the page calls each of them.
 */
export function readIgnored(heading: string): readonly string[] {
    const sentence = /\*\*Ignored:\*\* ([^.]+)\./u.exec(
        markdownSection(PAGE, heading)
    )?.[1];

    return (sentence ?? '').split(/, (?:and )?/u);
}

/**
 * Read the messages of the example.
 * @returns One for each block of bytes.
 */
export function readExample(): readonly ExampleMessage[] {
    return [
        ...markdownSection(PAGE, '## An example').matchAll(
            /```text\n([^`]*)```/gu
        )
    ].map(([, block = '']) => {
        const lines = block
            .trimEnd()
            .split('\n')
            .map((line) => {
                const [hex = '', note = ''] = line.split(/ {2,}/u);

                return { bytes: readHex(hex), note };
            });

        return {
            bytes: Uint8Array.from(lines.flatMap(({ bytes }) => bytes)),
            parts: lines.map(({ bytes, note }) => ({
                length: bytes.length,
                note
            }))
        };
    });
}
