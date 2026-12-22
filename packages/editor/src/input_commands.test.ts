/** Keyboard commands: chords as different platforms report them, nudge undo steps,
 *  the clipboard across documents. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type HarnessOptions, loadEngine, setupInput } from '../test/input_test_harness';
import { setLoadReporters } from './load_status';

/** Lets a test stand in for the font loader's subscription. */
const fontSubscription = vi.hoisted(() => ({
    add:
        (_cb: () => void): (() => void) =>
        () => {},
}));
vi.mock('./fonts', async (original) => ({
    ...(await original<typeof import('./fonts')>()),
    onFontLoaded: (cb: () => void) => fontSubscription.add(cb),
}));

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
const setup = (o?: HarnessOptions) => setupInput(wasm, o);

import { Engine } from '../engine/pkg/engine';

describe('⇧ chords when the browser reports the capital', () => {
    it('⇧⌘Z redoes and ⇧⌘G ungroups', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        const b = s.scene.addRect(100, 0, 50, 50);
        s.scene.moveNodesWorld([a], 0, 0);
        s.scene.undo();
        expect(s.roots()).toEqual([a]);
        s.key('Z', { ctrlKey: true, shiftKey: true });
        expect(s.roots()).toEqual([a, b]);
        s.select(s.scene.groupNodes([a, b]));
        s.key('G', { ctrlKey: true, shiftKey: true });
        expect(s.roots().sort()).toEqual([a, b].sort());
    });
    it('⌘Z still undoes with Caps Lock on', () => {
        const s = setup();
        s.scene.addRect(0, 0, 50, 50);
        s.key('Z', { metaKey: true });
        expect(s.roots()).toEqual([]);
    });
});

describe('nudges share an undo step only while they are one run', () => {
    it('not across an undo', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        s.select(a);
        s.key('ArrowRight');
        s.key('z', { metaKey: true });
        s.select(a);
        s.key('ArrowRight');
        s.key('z', { metaKey: true });
        expect(s.roots()).toEqual([a]);
        expect(s.bounds(a)).toEqual([0, 0, 50, 50]);
    });
    it('not across a change of selection', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        const b = s.scene.addRect(100, 0, 50, 50);
        s.select(a);
        s.key('ArrowRight');
        s.select(b);
        s.key('ArrowRight');
        s.key('z', { metaKey: true });
        expect(s.bounds(b)[0]).toBe(100);
        expect(s.bounds(a)[0]).toBe(1);
    });
    it('but a held arrow is one', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        s.select(a);
        for (let i = 0; i < 5; i++) s.key('ArrowRight');
        expect(s.bounds(a)[0]).toBe(5);
        s.key('z', { metaKey: true });
        expect(s.bounds(a)[0]).toBe(0);
    });
});

describe('the clipboard', () => {
    it('never pastes whatever shares an id in another document', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 50, 50);
        s.select(a);
        s.key('c', { metaKey: true });
        const first = s.scene.engine;
        s.scene.engine = new Engine();
        expect(s.e.add_ellipse(0, 0, 20, 20)).toBe(a);
        s.scene.invalidateCache();
        s.key('v', { metaKey: true });
        expect(s.roots()).toEqual([a]);
        // Back in the first document the copy is still good.
        s.scene.engine = first;
        s.scene.invalidateCache();
        s.key('v', { metaKey: true });
        expect(s.roots().length).toBe(2);
    });

    it('nor a copied artboard', () => {
        const s = setup();
        const id = s.scene.addArtboard(0, 0, 300, 300);
        s.input.selectArtboard(id);
        s.key('c', { metaKey: true });
        s.scene.engine = new Engine();
        s.scene.invalidateCache();
        const boards = s.scene.getArtboards().length;
        s.key('v', { metaKey: true });
        expect(s.scene.getArtboards().length).toBe(boards);
    });

    it('skips artboard contents deleted since the copy', () => {
        const s = setup();
        const id = s.scene.addArtboard(0, 0, 300, 300);
        const a = s.e.add_rect(50, 50, 50, 50);
        s.input.selectArtboard(id);
        s.key('c', { metaKey: true });
        s.scene.removeNodes([a]);
        const boards = s.scene.getArtboards().length;
        s.key('v', { metaKey: true });
        expect(s.scene.getArtboards().length).toBe(boards + 1);
        expect(s.roots()).toEqual([]);
    });
});

it('⌘A drops the selected guide, so Delete means the shapes', () => {
    const s = setup();
    s.withGuides();
    s.scene.addGuide('x', 300);
    s.e.add_rect(0, 0, 50, 50);
    s.click(300, 200);
    expect(s.input.selectedGuide).not.toBeNull();
    s.key('a', { metaKey: true });
    s.key('Delete');
    expect(s.roots()).toEqual([]);
    expect(s.scene.getGuides().x.length).toBe(1);
});

describe('dropping files', () => {
    const file = (name: string, content = '') =>
        ({
            name,
            type: '',
            text: async () => content,
            arrayBuffer: async () => new TextEncoder().encode(content).buffer,
        }) as unknown as File;
    const drop = (s: ReturnType<typeof setup>, ...files: File[]) =>
        s.input.onFileDrop(
            Object.assign(s.ev(0, 0), { dataTransfer: { files } }) as unknown as DragEvent,
        );
    const reported: string[] = [];
    beforeEach(() => {
        reported.length = 0;
        setLoadReporters({ failure: (m) => reported.push(m) });
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('reports a malformed SVG and still imports the next one', async () => {
        const s = setup();
        const parseSVG = vi.fn(async (text: string) => {
            if (text === 'bad') throw new Error('The file is not a valid SVG.');
            s.scene.addRect(0, 0, 10, 10);
        });
        Object.assign(s.ui, { parseSVG });
        await drop(s, file('broken.svg', 'bad'), file('fine.svg', 'good'));
        expect(reported.length).toBe(1);
        expect(reported[0]).toContain('broken.svg');
        expect(reported[0]).toContain('not a valid SVG');
        expect(s.roots().length).toBe(1);
    });

    it('never replaces a document opened while the file was being read', async () => {
        const s = setup();
        const dropped = file('drawing.dadaki', 'x');
        const other = new Engine();
        const kept = other.add_rect(0, 0, 10, 10);
        const load = vi.spyOn(other, 'load_document');
        dropped.arrayBuffer = async () => {
            s.scene.engine = other;
            return new ArrayBuffer(1);
        };
        await drop(s, dropped);
        expect(load).not.toHaveBeenCalled();
        expect(s.roots()).toEqual([kept]);
        expect(reported[0]).toContain('drawing.dadaki');
    });
});

describe('dispose', () => {
    it('stops answering the page', () => {
        const s = setup({ zoom: 3 });
        const a = s.scene.addRect(0, 0, 50, 50);
        s.select(a);
        const press = (key: string) =>
            window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        const nudge = vi.spyOn(s.scene, 'moveNodesWorld');
        const wheel = vi.spyOn(s.input, 'onWheel').mockImplementation(() => {});
        press('ArrowRight');
        window.dispatchEvent(new WheelEvent('wheel'));
        expect(nudge).toHaveBeenCalledTimes(1);
        expect(wheel).toHaveBeenCalledTimes(1);

        s.input.dispose();
        s.input.dispose(); // harmless twice
        press('ArrowRight');
        press('Delete');
        window.dispatchEvent(new WheelEvent('wheel'));
        window.dispatchEvent(new MouseEvent('mousemove'));
        expect(nudge).toHaveBeenCalledTimes(1);
        expect(wheel).toHaveBeenCalledTimes(1);
        expect(s.roots()).toEqual([a]);
        expect(s.scene.viewZoom()).toBe(1);
        expect(s.scene.historyContext).toBeNull();
    });

    it('leaves no listener on the window or the canvas, nor a font subscription', () => {
        const untied: string[] = [];
        const signals: AbortSignal[] = [];
        const note = (type: string, opts?: boolean | AddEventListenerOptions) => {
            const signal = typeof opts === 'object' ? opts.signal : undefined;
            if (signal) signals.push(signal);
            else untied.push(type);
        };
        // jsdom's window has its own copy of the method.
        vi.spyOn(window, 'addEventListener').mockImplementation((type, _fn, opts) =>
            note(type, opts),
        );
        vi.spyOn(HTMLCanvasElement.prototype, 'addEventListener').mockImplementation(
            (type: string, _fn: unknown, opts?: boolean | AddEventListenerOptions) =>
                note(type, opts),
        );
        const unsubscribe = vi.fn();
        vi.spyOn(fontSubscription, 'add').mockReturnValue(unsubscribe);
        const s = setup();
        vi.restoreAllMocks();
        expect(untied).toEqual([]);
        expect(signals.length).toBeGreaterThan(10);
        s.input.dispose();
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
});
