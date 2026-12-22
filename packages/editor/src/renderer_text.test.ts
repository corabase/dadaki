// @vitest-environment node
/**
 * What the renderer puts on screen for text nodes, read back as pixels.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    addPath,
    addText,
    BLUE,
    extent,
    GREEN,
    type Harness,
    interBytes,
    isBlue,
    isGreen,
    isRed,
    leaked,
    liveHandles,
    loadInter,
    made,
    makeRenderer,
    RED,
    readPng,
    setStyle,
    setupRendering,
    stroke,
} from '../test/render_harness';
import { onFontLoaded, registerEmbeddedFaces } from './fonts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const fetched: string[] = [];
beforeAll(async () => {
    await setupRendering();
});
beforeEach(() => {
    fetched.length = 0;
    vi.stubGlobal('fetch', async (url: string) => {
        fetched.push(url);
        return { ok: false, status: 404 };
    });
});

const ink = (h: Harness) => extent(h.frame(), isRed);

describe('text on a path', () => {
    function onPath(h: Harness, text: string, family: string) {
        const path = addPath(
            h,
            [
                [0, 60],
                [190, 60],
            ],
            false,
            { fills: [], strokes: [] },
        );
        const id = h.engine.add_text(0, 0, text, 30);
        h.scene.setTextPath(id, path);
        h.engine.set_text_properties(id, family, 0, 1.2);
        setStyle(h, id, { fills: [RED], strokes: [] });
        return id;
    }

    // First: it needs the family not to be loaded yet.
    it('asks for its font, and is drawn in it once it arrives', () => {
        const h = makeRenderer();
        onPath(h, 'HHHH', 'Inter');
        h.frame();
        expect(fetched.length).toBeGreaterThan(0);

        loadInter();
        expect(ink(h)?.n ?? 0).toBeGreaterThan(300);
    });

    it('honors letter spacing', () => {
        loadInter();
        const h = makeRenderer();
        const id = onPath(h, 'HHH', 'Inter');
        const tight = ink(h)!;
        h.engine.set_text_style(id, 400, false, 20);
        h.scene.invalidateCache();
        const spaced = ink(h)!;
        expect(spaced.x1 - tight.x1).toBeGreaterThanOrEqual(38);
        expect(spaced.x1 - tight.x1).toBeLessThanOrEqual(42);
    });

    it('uses the bold and italic faces', () => {
        loadInter();
        const h = makeRenderer();
        const id = onPath(h, 'HHH', 'Inter');
        h.frame();
        for (const [weight, italic] of [
            [700, false],
            [400, true],
        ] as const) {
            const before = made('Typeface.MakeFreeTypeFaceFromData');
            h.engine.set_text_style(id, weight, italic, 0);
            h.scene.invalidateCache();
            h.frame();
            expect(made('Typeface.MakeFreeTypeFaceFromData') - before).toBe(1);
        }
    });

    it('stays when its path runs far past the viewport', () => {
        loadInter();
        const h = makeRenderer();
        const path = addPath(
            h,
            [
                [0, 60],
                [4000, 60],
            ],
            false,
            { fills: [], strokes: [] },
        );
        const id = addText(h, 0, 0, 'HHHH', 30);
        h.scene.setTextPath(id, path);
        h.scene.invalidateCache();
        expect(ink(h)?.n ?? 0).toBeGreaterThan(300);
    });
});

describe('alignment', () => {
    beforeAll(() => loadInter());

    it.each([
        ['left', 0],
        ['center', 1],
        ['right', 2],
    ])('draws %s-aligned text inside its selection box', (_name, align) => {
        const h = makeRenderer(300, 100);
        const id = addText(h, 150, 60, 'HHHH', 30, align);
        const box = h.r.getTextLocalBounds(id)!;
        const drawn = ink(h)!;
        expect(drawn.n).toBeGreaterThan(300);
        // Side bearings keep the ink a few pixels inside the box.
        expect(drawn.x0).toBeGreaterThanOrEqual(Math.floor(150 + box.x));
        expect(drawn.x0).toBeLessThanOrEqual(150 + box.x + 6);
        expect(drawn.x1).toBeLessThanOrEqual(Math.ceil(150 + box.x + box.w));
        expect(drawn.x1).toBeGreaterThanOrEqual(150 + box.x + box.w - 6);
    });

    it.each([0, 1, 2])('breaks lines only at newlines (align %i)', (align) => {
        const h = makeRenderer(500, 160);
        addText(h, 250, 40, 'WWWWWWWWWW\ni', 20, align);
        // Two lines at 24 units; a wrapped first line would add a third.
        expect(ink(h)!.y1).toBeLessThanOrEqual(66);
    });
});

describe('paint', () => {
    beforeAll(() => loadInter());

    it('fills glyphs with a gradient', () => {
        const h = makeRenderer(200, 80);
        const id = addText(h, 10, 60, 'HHHHHH', 40);
        setStyle(h, id, {
            fills: [
                {
                    gradient_type: 'Linear',
                    stops: [
                        { offset: 0, color: RED },
                        { offset: 1, color: BLUE },
                    ],
                    start_x: 0,
                    start_y: 0,
                    end_x: 150,
                    end_y: 0,
                },
            ],
        });
        const frame = h.frame();
        const red = extent(frame, isRed)!;
        const blue = extent(frame, isBlue)!;
        expect(red.n).toBeGreaterThan(50);
        expect(blue.n).toBeGreaterThan(50);
        expect(red.x1).toBeLessThan(blue.x0);
    });

    it.each(['Center', 'Outer'])('strokes glyphs around their fill (%s)', (alignment) => {
        const h = makeRenderer(200, 80);
        const id = addText(h, 10, 60, 'HHH', 50);
        setStyle(h, id, { fills: [RED], strokes: [stroke(BLUE, 2, { alignment })] });
        const frame = h.frame();
        expect(extent(frame, isRed)?.n ?? 0).toBeGreaterThan(100);
        expect(extent(frame, isBlue)?.n ?? 0).toBeGreaterThan(100);
    });

    it('blends', () => {
        const h = makeRenderer(200, 80);
        const back = h.engine.add_rect(0, 0, 200, 80);
        setStyle(h, back, { fills: [GREEN], strokes: [] });
        const id = addText(h, 10, 60, 'HHH', 50);
        setStyle(h, id, { blend_mode: 1 }); // red × green = black
        const frame = h.frame();
        expect(ink(h)).toBeNull();
        const black = extent(frame, (r, g, b) => r + g + b < 30);
        expect(black?.n ?? 0).toBeGreaterThan(100);
        expect(extent(frame, isGreen)).not.toBeNull();
    });
});

it('exports text that is being edited, which the screen leaves to the overlay', async () => {
    loadInter();
    const h = makeRenderer(200, 80);
    const id = addText(h, 10, 60, 'HHH', 40);
    h.r.editingTextId = id;
    h.scene.invalidateCache();
    expect(ink(h)).toBeNull();
    const png = await readPng(h.r.exportPNG(1, { x: 0, y: 0, w: 200, h: 80 }));
    expect(extent(png, isRed)?.n ?? 0).toBeGreaterThan(300);
});

describe('font provider', () => {
    it('registers each face once, however many loads follow', () => {
        loadInter();
        const h = makeRenderer();
        addText(h, 10, 60, 'H', 20);
        h.frame();
        const before = made('Typeface.MakeFreeTypeFaceFromData');
        const providers = made('TypefaceFontProvider.Make');
        const bytes = interBytes();
        for (const family of ['A', 'B', 'C']) {
            registerEmbeddedFaces([{ family, weight: 400, italic: false, bytes }]);
            h.frame();
        }
        expect(made('TypefaceFontProvider.Make')).toBe(providers);
        expect(made('Typeface.MakeFreeTypeFaceFromData') - before).toBeLessThanOrEqual(3);
    });

    it('stops listening for fonts when told to', () => {
        const cb = vi.fn();
        const off = onFontLoaded(cb);
        off();
        loadInter();
        expect(cb).not.toHaveBeenCalled();
    });

    it('leaks nothing over repeated font loads', () => {
        loadInter();
        const h = makeRenderer();
        addText(h, 10, 60, 'HH', 20, 1);
        h.frame();
        const before = liveHandles();
        for (let i = 0; i < 3; i++) {
            loadInter();
            h.frame();
        }
        expect(leaked(before)).toEqual({});
    });
});
