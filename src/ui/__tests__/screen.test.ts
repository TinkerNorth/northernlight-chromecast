// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { createScreenRenderer } from '../screen';

beforeEach(() => {
    document.body.replaceChildren();
});

/**
 * Put an empty element on the page.
 * @param id - Element id.
 * @returns The element.
 */
function mount(id: string): HTMLElement {
    const element = document.createElement('div');

    element.id = id;
    document.body.append(element);

    return element;
}

describe('createScreenRenderer', () => {
    test('throws when #screen or #status is missing', () => {
        expect(() => createScreenRenderer(document)).toThrow(
            'the page has no #screen element'
        );
        mount('screen');
        expect(() => createScreenRenderer(document)).toThrow(
            'the page has no #status element'
        );
    });

    test('is frozen, writes the status as plain text and hides and shows the screen', () => {
        const screen = mount('screen');
        const status = mount('status');
        const renderer = createScreenRenderer(document);

        expect(Object.isFrozen(renderer)).toBe(true);
        renderer.setStatus('<img src=x onerror=alert(1)><b>Ready</b>');
        expect(status.textContent).toBe(
            '<img src=x onerror=alert(1)><b>Ready</b>'
        );
        expect(status.childElementCount).toBe(0);
        renderer.setHidden(true);
        expect(screen.hidden).toBe(true);
        renderer.setHidden(false);
        expect(screen.hidden).toBe(false);
    });
});
