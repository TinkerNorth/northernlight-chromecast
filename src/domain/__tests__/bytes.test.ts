import { describe, expect, test } from 'vitest';
import {
    asByteView,
    bytesEqual,
    hasHeaderMagic,
    readFloat64Le,
    readUint16Le,
    readUint32Le,
    readUint8
} from '../bytes';

describe('bytes helpers', () => {
    test('bytesEqual compares nullable Uint8Array buffers byte-for-byte', () => {
        const a = new Uint8Array([1, 2, 3]);
        const same = new Uint8Array([1, 2, 3]);
        const diff = new Uint8Array([1, 9, 3]);
        const shorter = new Uint8Array([1, 2]);

        expect(bytesEqual(null, null)).toBe(true);
        expect(bytesEqual(a, a)).toBe(true);
        expect(bytesEqual(a, same)).toBe(true);
        expect(bytesEqual(a, null)).toBe(false);
        expect(bytesEqual(null, a)).toBe(false);
        expect(bytesEqual(a, shorter)).toBe(false);
        expect(bytesEqual(a, diff)).toBe(false);
    });

    test('asByteView returns Uint8Array directly and wraps ArrayBuffer without copying', () => {
        const bytes = new Uint8Array([4, 5, 6]);

        expect(asByteView(bytes)).toBe(bytes);
        expect([...asByteView(bytes.buffer)]).toEqual([4, 5, 6]);
    });

    test('hasHeaderMagic and little-endian readers decode subarrays without DataView allocation', () => {
        const backing = new Uint8Array(24);
        const view = new DataView(backing.buffer);

        backing.set([0x44, 0x48, 0x57, 0x43], 2);
        view.setUint8(6, 0xab);
        view.setUint16(7, 0xbeef, true);
        view.setUint32(9, 0xdeadbeef, true);
        view.setFloat64(13, 1234.5678, true);

        const slice = backing.subarray(2, 22);

        expect(hasHeaderMagic(slice, 19, 0x44, 0x48, 0x57, 0x43)).toBe(true);
        expect(hasHeaderMagic(slice, 21, 0x44, 0x48, 0x57, 0x43)).toBe(false);
        expect(hasHeaderMagic(slice, 4, 0x44, 0x48, 0x57, 0x00)).toBe(false);
        expect(readUint8(slice, 4)).toBe(0xab);
        expect(readUint16Le(slice, 5)).toBe(0xbeef);
        expect(readUint32Le(slice, 7)).toBe(0xdeadbeef);
        expect(readFloat64Le(slice, 11)).toBeCloseTo(1234.5678, 8);
    });
});
