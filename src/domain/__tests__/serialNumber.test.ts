import { describe, expect, test } from 'vitest';
import { isOvertaken, serialDistance } from '../serialNumber';

describe('serialDistance', () => {
    test.each([
        [0, 0, 0],
        [1, 2, 1],
        [2, 1, -1],
        [0xffffffff, 0, 1],
        [0, 0xffffffff, -1],
        [0xfffffff0, 0x10, 0x20],
        [0, 0x7fffffff, 0x7fffffff],
        [0, 0x80000001, -0x7fffffff]
    ])('from %i to %i is %i', (from, to, distance) => {
        expect(serialDistance(from, to)).toBe(distance);
    });
});

describe('isOvertaken', () => {
    test.each([
        [7, 8, true],
        [7, 7, false],
        [7, 6, false],
        [7, 1007, true],
        [7, 1008, false],
        [0xffffffff, 0, true],
        [0, 0xffffffff, false],
        [0xfffffff0, 984, true],
        [0xfffffff0, 985, false]
    ])('frame %i by frame %i: %s', (frameId, newerId, expected) => {
        expect(isOvertaken(frameId, newerId)).toBe(expected);
    });
});
