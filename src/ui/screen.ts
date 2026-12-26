export interface ScreenRenderer {
    readonly setHidden: (hidden: boolean) => void;
    readonly setStatus: (text: string) => void;
}

/**
 * Find an element the page must have.
 * @param doc - The page document.
 * @param id - Element id.
 * @returns The element.
 */
export function requireElement(doc: Document, id: string): HTMLElement {
    const element = doc.getElementById(id);

    if (element === null) {
        throw new Error(`the page has no #${id} element`);
    }

    return element;
}

/**
 * Create the renderer for the receiver's screen: the glyph, which is in the
 * page, and the status line. Text is only ever set through textContent.
 * @param doc - The page document.
 * @returns Frozen ScreenRenderer.
 */
export function createScreenRenderer(doc: Document): ScreenRenderer {
    const screen = requireElement(doc, 'screen');
    const status = requireElement(doc, 'status');

    return Object.freeze({
        setHidden: (hidden: boolean): void => {
            screen.hidden = hidden;
        },
        setStatus: (text: string): void => {
            status.textContent = text;
        }
    });
}
