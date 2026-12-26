import { describe, expect, it } from 'vitest';
import { createPrng } from '../../test/prng';
import { measureDisplay } from '../display';

const SEED = 0x64_69_73_70;
const ITERATIONS = 5000;

describe('display size fuzzing', () => {
    it('is either unknown or two positive whole numbers, whatever the browser reports', () => {
        const prng = createPrng(SEED);
        let known = 0;

        for (let index = 0; index < ITERATIONS; index += 1) {
            const size = measureDisplay(
                {
                    devicePixelRatio: prng.hostileNumber(),
                    screen: {
                        height: prng.hostileNumber(),
                        width: prng.hostileNumber()
                    }
                },
                prng.bool()
            );
            const label = `seed ${prng.seed} iteration ${index}`;

            if (size !== null) {
                known += 1;
                expect(Object.keys(size).sort(), label).toEqual([
                    'height',
                    'width'
                ]);
                expect(Number.isSafeInteger(size.width), label).toBe(true);
                expect(Number.isSafeInteger(size.height), label).toBe(true);
                expect(size.width, label).toBeGreaterThan(0);
                expect(size.height, label).toBeGreaterThan(0);
            }
        }

        expect(known).toBeGreaterThan(0);
        expect(known).toBeLessThan(ITERATIONS);
    });
});
