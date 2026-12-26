export const REPORT_SCHEMA = 1;

export type JsonPrimitive = boolean | number | string | null;

export type JsonValue =
    | JsonPrimitive
    | readonly JsonValue[]
    | { readonly [key: string]: JsonValue };

export type SectionOutcome =
    | { readonly ok: true; readonly value: JsonValue }
    | { readonly error: string; readonly ok: false };

export const SECTION_NAMES = /* @__PURE__ */ Object.freeze([
    'identity',
    'screen',
    'frameRate',
    'webCodecs',
    'mediaSource',
    'decodingInfo',
    'webRtc',
    'webGl',
    'audio',
    'video',
    'apis'
] as const);

export type SectionName = (typeof SECTION_NAMES)[number];

export interface CapabilityReport {
    readonly finishedAt: string;
    readonly receiverVersion: string;
    readonly schema: typeof REPORT_SCHEMA;
    readonly sections: Readonly<Record<SectionName, SectionOutcome>>;
    readonly startedAt: string;
}

/**
 * Recursively freeze every reachable object and array in place, stopping on
 * references already visited during this traversal and skipping ArrayBufferView
 * instances because Object.freeze throws on non-empty typed arrays.
 * @param value - Value to inspect and freeze.
 * @param seen - Objects already visited during this traversal.
 */
function freezeGraph(value: unknown, seen: WeakSet<object>): void {
    if (
        typeof value !== 'object' ||
        value === null ||
        ArrayBuffer.isView(value) ||
        seen.has(value)
    ) {
        return;
    }

    seen.add(value);
    Object.freeze(value);

    for (const key of Object.keys(value)) {
        const child: unknown = Reflect.get(value, key);

        freezeGraph(child, seen);
    }
}

/**
 * Deeply freeze an object or array graph in place so callers cannot mutate it.
 * @param value - Value to freeze.
 * @returns The same value, deeply frozen.
 */
export function deepFreeze<T>(value: T): T {
    freezeGraph(value, new WeakSet());

    return value;
}

/**
 * Collapse line breaks into single spaces and trim surrounding whitespace.
 * @param text - Raw text to normalize.
 * @returns Single-line trimmed text.
 */
function singleLine(text: string): string {
    return text.replace(/[\r\n]+/gu, ' ').trim();
}

/**
 * Tell whether an error means this device cannot do what was asked, so trying
 * again the same way cannot help. It follows the platform's own vocabulary: a
 * DOMException or Error named NotSupportedError.
 * @param error - Thrown value.
 * @returns True for a NotSupportedError.
 */
export function isNotSupportedError(error: unknown): boolean {
    return error instanceof Error && error.name === 'NotSupportedError';
}

/**
 * Describe a thrown value in one line without throwing on null-prototype or
 * otherwise unprintable objects.
 * @param error - Value caught from a rejected promise or a throw.
 * @returns A non-empty single-line error description.
 */
export function describeError(error: unknown): string {
    try {
        if (error instanceof Error) {
            const message = singleLine(error.message);

            if (message.length > 0) {
                return message;
            }

            const name = singleLine(error.name);

            return name.length > 0 ? name : 'Error';
        }

        const text = singleLine(String(error));

        return text.length > 0 ? text : 'unknown error';
    } catch {
        return 'unknown error';
    }
}

/**
 * Narrow an object to an iterable ArrayBufferView (all typed arrays, excluding
 * DataView which has no iterator).
 * @param value - Candidate object.
 * @returns True when value is a TypedArray instance.
 */
function isTypedArray(
    value: object
): value is ArrayBufferView & Iterable<unknown> {
    return (
        ArrayBuffer.isView(value) &&
        typeof Reflect.get(value, Symbol.iterator) === 'function'
    );
}

/**
 * Convert a container object (array or plain object) into frozen JSON data,
 * tracking it on the active recursion stack so reference cycles become
 * '[Circular]'.
 * @param value - Array or plain object.
 * @param seen - Active ancestor objects on the current recursion path.
 * @returns Frozen JSON array or object, or '[Circular]'.
 */
function convertContainer(value: object, seen: WeakSet<object>): JsonValue {
    if (seen.has(value)) {
        return '[Circular]';
    }

    seen.add(value);

    try {
        if (Array.isArray(value)) {
            return Object.freeze(
                Array.from(value, (item: unknown): JsonValue =>
                    item === undefined ? null : convertToJson(item, seen)
                )
            );
        }

        const fields: [string, JsonValue][] = [];

        for (const [key, field] of Object.entries(value)) {
            if (field !== undefined) {
                fields.push([key, convertToJson(field, seen)]);
            }
        }

        return Object.freeze(Object.fromEntries(fields));
    } finally {
        seen.delete(value);
    }
}

/**
 * Convert a Date to its ISO string. An object that merely inherits from
 * Date.prototype has no time value (getTime() throws), so it is not a Date.
 * @param value - Object passing instanceof Date.
 * @returns ISO string, 'Invalid Date', or null for a non-Date impostor.
 */
function convertDate(value: Date): string | null {
    let time: number;

    try {
        time = value.getTime();
    } catch {
        return null;
    }

    return Number.isNaN(time) ? 'Invalid Date' : value.toISOString();
}

/**
 * Convert an object into frozen JSON data: Dates become ISO strings, Errors
 * their description, typed arrays arrays of their items, and any other object
 * a JSON array or object.
 * @param value - Non-null object.
 * @param seen - Active ancestor objects on the current recursion path.
 * @returns Frozen JSON data.
 */
function convertObject(value: object, seen: WeakSet<object>): JsonValue {
    const date = value instanceof Date ? convertDate(value) : null;

    if (date !== null) {
        return date;
    }

    if (value instanceof Error) {
        return describeError(value);
    }

    if (isTypedArray(value)) {
        return Object.freeze(
            Array.from(value, (item: unknown): JsonValue =>
                convertToJson(item, seen)
            )
        );
    }

    return convertContainer(value, seen);
}

/**
 * Recursively convert an unknown value into frozen plain JSON data while
 * breaking reference cycles on the active recursion stack.
 * @param value - Value of unknown shape.
 * @param seen - Active ancestor objects on the current recursion path.
 * @returns Frozen JSON data.
 */
function convertToJson(value: unknown, seen: WeakSet<object>): JsonValue {
    if (
        value === null ||
        typeof value === 'boolean' ||
        typeof value === 'string'
    ) {
        return value;
    }

    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }

    if (typeof value === 'object') {
        return convertObject(value, seen);
    }

    return typeof value === 'bigint' ? value.toString() : typeof value;
}

/**
 * Convert any value a browser API returned into frozen plain JSON data.
 * Handles reference cycles, Dates, Errors, typed arrays, non-finite numbers
 * and bigints safely.
 * @param value - Value of unknown shape.
 * @returns Frozen JSON data. Undefined object fields are dropped; a bigint becomes its digits; any other non-JSON value becomes the name of its type.
 */
export function toJsonValue(value: unknown): JsonValue {
    return convertToJson(value, new WeakSet());
}

/**
 * Return a value that the caller knows is present, failing loudly when it is not.
 * @param value - Value that may be undefined by its type only.
 * @param label - Name used in the error message.
 * @returns The value.
 */
export function expectDefined<T>(value: T | undefined, label: string): T {
    if (value === undefined) {
        throw new Error(`${label} is missing`);
    }

    return value;
}
