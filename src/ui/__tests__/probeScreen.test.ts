// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { createProbeScreenRenderer } from '../probeScreen';

beforeEach(() => {
    document.body.replaceChildren();
});

/**
 * Mount the specified subset of screen elements in the document body.
 * @param ids - Element ids to mount.
 */
function mountElements(ids: readonly ('rows' | 'status' | 'version')[]): void {
    const tags: Record<'rows' | 'status' | 'version', string> = {
        rows: 'ol',
        status: 'div',
        version: 'footer'
    };
    const nodes = ids.map((id) => {
        const element = document.createElement(tags[id]);

        element.id = id;

        return element;
    });

    document.body.replaceChildren(...nodes);
}

describe('createProbeScreenRenderer', () => {
    test('throws when #status, #rows or #version is missing', () => {
        expect(() => createProbeScreenRenderer(document)).toThrow(
            'the page has no #status element'
        );

        mountElements(['status']);
        expect(() => createProbeScreenRenderer(document)).toThrow(
            'the page has no #rows element'
        );

        mountElements(['status', 'rows']);
        expect(() => createProbeScreenRenderer(document)).toThrow(
            'the page has no #version element'
        );
    });

    test('returns a frozen renderer and writes status and version as plain text', () => {
        mountElements(['status', 'rows', 'version']);

        const renderer = createProbeScreenRenderer(document);

        expect(Object.isFrozen(renderer)).toBe(true);

        renderer.setStatus('<img src=x onerror=alert(1)><b>Ready</b>');
        renderer.setVersion('<script>alert(1)</script>0.1.0');

        expect(document.getElementById('status')?.textContent).toBe(
            '<img src=x onerror=alert(1)><b>Ready</b>'
        );
        expect(document.querySelector('#status *')).toBeNull();
        expect(document.getElementById('version')?.textContent).toBe(
            '<script>alert(1)</script>0.1.0'
        );
        expect(document.querySelector('#version *')).toBeNull();
    });

    test('renders row labels and text safely', () => {
        mountElements(['status', 'rows', 'version']);

        const renderer = createProbeScreenRenderer(document);

        renderer.addRow('<b>webCodecs</b>', '{available:true}');
        renderer.addRow('audio', '<script>x</script>');

        const readRows = (): [string, string][][] =>
            [...document.querySelectorAll('#rows > li.row')].map((row) =>
                [...row.children].map((cell) => [
                    cell.className,
                    cell.textContent
                ])
            );

        expect(readRows()).toEqual([
            [
                ['rowLabel', '<b>webCodecs</b>'],
                ['rowText', '{available:true}']
            ],
            [
                ['rowLabel', 'audio'],
                ['rowText', '<script>x</script>']
            ]
        ]);
        expect(document.querySelector('#rows b')).toBeNull();
        expect(document.querySelector('#rows script')).toBeNull();
    });
});
