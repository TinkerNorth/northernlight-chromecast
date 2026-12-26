import type { DisplaySize } from './protocol';

const UHD_DISPLAY: DisplaySize = Object.freeze({ height: 2160, width: 3840 });

/** The part of the browser's global scope that says how large the screen is. */
export interface DisplayScope {
    readonly devicePixelRatio: number;
    readonly screen?: { readonly height: number; readonly width: number };
}

/**
 * Convert one side of the screen to physical pixels.
 * @param cssPixels - Side length in CSS pixels.
 * @param devicePixelRatio - Physical pixels per CSS pixel.
 * @returns Whole physical pixels, or null when the numbers describe no screen.
 */
function toPhysicalPixels(
    cssPixels: number,
    devicePixelRatio: number
): number | null {
    const pixels = Math.round(cssPixels * devicePixelRatio);

    return cssPixels > 0 && Number.isSafeInteger(pixels) && pixels > 0
        ? pixels
        : null;
}

/**
 * Measure the screen in physical pixels, as best the page can know. On 4K
 * Cast devices whose web UI framebuffer renders below 4K, promotes a smaller
 * measured size to 3840x2160 when the platform reports 4K display support.
 * @param scope - Browser scope.
 * @param is4kSupported - Whether the Cast platform reports 4K output support.
 * @returns Frozen display size, or null when it cannot be known.
 */
export function measureDisplay(
    scope: DisplayScope,
    is4kSupported = false
): DisplaySize | null {
    if (scope.screen === undefined) {
        return null;
    }

    const height = toPhysicalPixels(
        scope.screen.height,
        scope.devicePixelRatio
    );
    const width = toPhysicalPixels(scope.screen.width, scope.devicePixelRatio);

    if (height === null || width === null) {
        return null;
    }

    if (
        is4kSupported &&
        width < UHD_DISPLAY.width &&
        height < UHD_DISPLAY.height
    ) {
        return UHD_DISPLAY;
    }

    return Object.freeze({ height, width });
}
