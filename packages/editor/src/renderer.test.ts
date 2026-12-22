// @vitest-environment node
/**
 * The renderer's frames and caches: that nothing visible is culled or clipped,
 * that the shortcuts (sprites, drag snapshots, retained pictures) show what a
 * plain frame would, and that an edit rebuilds only what it changed.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
    addPath,
    addRect,
    addText,
    BLUE,
    extent,
    flushTimers,
    GREEN,
    type Harness,
    isBlue,
    isRed,
    leaked,
    liveHandles,
    loadInter,
    made,
    makeRenderer,
    pendingTimers,
    pngBytes,
    RED,
    readPng,
    setStyle,
    setupRendering,
    stroke,
    windowListenerCount,
} from '../test/render_harness';
import type { InputManager } from './input';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
beforeAll(async () => {
    await setupRendering();
    loadInter();
});

/** Move the default artboard away, so its white page isn't behind the artwork. */
const noPage = (h: Harness) => h.scene.engine!.set_artboard_bounds(1, -5000, -5000, 10, 10);
const effects = (h: Harness, id: number, list: object[]) => {
    h.engine.set_node_effects(id, JSON.stringify(list));
    h.scene.invalidateCache();
};
const shadow = (dx: number) => ({ DropShadow: { dx, dy: 0, blur: 0, color: BLUE } });

describe('culling', () => {
    it('exports a stroke and a shadow that reach in from outside the bounds', async () => {
        const h = makeRenderer();
        const a = addRect(h, -30, 10, 20, 40);
        setStyle(h, a, { strokes: [stroke(RED, 40)] });
        const b = addRect(h, -60, 80, 20, 20, GREEN);
        effects(h, b, [shadow(80)]);
        const png = await readPng(h.r.exportPNG(1, { x: 0, y: 0, w: 200, h: 150 }));
        expect(extent(png, isRed)?.x1).toBe(9);
        expect(extent(png, isBlue)?.x1).toBe(39);
    });

    it('draws a stroke the view is zoomed right into', () => {
        const h = makeRenderer();
        const id = addRect(h, 0, 0, 100, 100, GREEN);
        setStyle(h, id, { strokes: [stroke(RED, 60)] });
        h.r.zoom = 10;
        h.r.pan = { x: 280, y: -400 }; // x -28…-8, all inside the left stroke
        expect(extent(h.frame(), isRed)?.n).toBe(200 * 150);
    });

    it('keeps an offscreen neighbor’s stroke during a drag', () => {
        const h = makeRenderer();
        noPage(h);
        const moving = addRect(h, 100, 100, 20, 20);
        const still = addRect(h, -60, 20, 50, 50, BLUE);
        setStyle(h, still, { strokes: [stroke(BLUE, 60)] });
        const idle = extent(h.frame(), isBlue);
        expect(idle).not.toBeNull();
        expect(h.r.beginDragLayerCache([moving])).toBe(true);
        expect(extent(h.frame(), isBlue)).toEqual(idle);
    });

    it('draws a rotated group whose corner alone is in view', () => {
        const h = makeRenderer();
        noPage(h);
        const ids = [addRect(h, -100, -100, 100, 100), addRect(h, -100, -100, 10, 10)];
        const g = h.engine.group_nodes(JSON.stringify(ids));
        const c = Math.SQRT1_2;
        h.engine.set_node_transform_matrix(g, JSON.stringify([c, c, 0, -c, c, 0, 60, 60, 1]));
        h.scene.invalidateCache();
        expect(extent(h.frame(), isRed)?.n ?? 0).toBeGreaterThan(200);
    });
});

describe('group sprites', () => {
    function bakedAndDirect(build: (h: Harness) => number[]) {
        const h = makeRenderer(300, 200);
        noPage(h);
        h.engine.group_nodes(JSON.stringify(build(h)));
        h.scene.invalidateCache();
        const any = (r: number) => r > 60;
        const direct = extent(h.frame(), any)!;
        const bakes = made('MakeRenderTarget');
        flushTimers();
        expect(made('MakeRenderTarget')).toBeGreaterThan(bakes);
        return { direct, baked: extent(h.frame(), any)! };
    }
    const cells = (h: Harness) =>
        Array.from({ length: 9 }, (_, i) =>
            addRect(h, 120 + (i % 3) * 10, 80 + Math.floor(i / 3) * 10, 8, 8),
        );

    it.each<[string, (h: Harness) => number[]]>([
        [
            'wide strokes',
            (h) =>
                cells(h).map((id) => {
                    setStyle(h, id, { strokes: [stroke(RED, 40)] });
                    return id;
                }),
        ],
        [
            'far shadows',
            (h) =>
                cells(h).map((id) => {
                    effects(h, id, [{ DropShadow: { dx: 60, dy: 0, blur: 0, color: RED } }]);
                    return id;
                }),
        ],
        [
            'wide glyphs',
            (h) =>
                Array.from({ length: 8 }, (_, i) => addText(h, 10, 20 + i * 20, 'WWWWWWWWWW', 20)),
        ],
    ])('do not clip %s', (_name, build) => {
        const { direct, baked } = bakedAndDirect(build);
        for (const side of ['x0', 'x1', 'y0', 'y1'] as const) {
            expect(Math.abs(baked[side] - direct[side])).toBeLessThanOrEqual(1);
        }
    });

    it('look the same as the drawing they replace', () => {
        const h = makeRenderer(300, 200);
        h.r.zoom = 0.71;
        h.r.pan = { x: 10.3, y: 7.8 };
        const lines = Array.from({ length: 9 }, (_, i) =>
            addText(h, 10.4, 20 + i * 22.3, 'Sharp text', 20),
        );
        h.engine.group_nodes(JSON.stringify(lines));
        h.scene.invalidateCache();
        const direct = h.frame().data.slice();
        const bakes = made('MakeRenderTarget');
        flushTimers();
        expect(made('MakeRenderTarget')).toBeGreaterThan(bakes);
        const baked = h.frame().data;
        let worst = 0;
        for (let i = 0; i < direct.length; i++) {
            worst = Math.max(worst, Math.abs(direct[i] - baked[i]));
        }
        expect(worst).toBeLessThanOrEqual(3);
    });
});

describe('drag snapshots', () => {
    it('show what scrolls into view during the drag, then resume', () => {
        const h = makeRenderer();
        noPage(h);
        const moving = addRect(h, 10, 10, 20, 20);
        addRect(h, 210, 40, 60, 60, BLUE);
        h.frame();
        h.r.beginDragLayerCache([moving]);
        h.scene.moveNode(moving, 5, 5);
        h.r.pan = { x: -100, y: 0 };
        expect(extent(h.frame(), isBlue)).toMatchObject({ x0: 110, x1: 169 });

        // The view has settled: the next frame snapshots again.
        const cull = vi.spyOn(h.scene, 'getPaintedNodes');
        expect(extent(h.frame(), isBlue)).toMatchObject({ x0: 110, x1: 169 });
        expect(cull).toHaveBeenCalledTimes(3); // below, above, and the moving node
        h.scene.moveNode(moving, 5, 5);
        h.frame();
        expect(cull).toHaveBeenCalledTimes(4); // only the moving node
        h.r.endDragLayerCache();
    });

    it('do not hold a stale boolean, or a ghost of the dragged node', () => {
        const h = makeRenderer();
        noPage(h);
        const a = addRect(h, 100, 20, 30, 30, BLUE);
        const b = addRect(h, 115, 35, 30, 30, BLUE);
        const g = h.engine.group_nodes(JSON.stringify([a, b]));
        h.engine.set_boolean_op(g, 0);
        setStyle(h, g, { fills: [BLUE], strokes: [] });
        const moving = addRect(h, 10, 100, 20, 20);
        h.frame();
        h.scene.engine!.move_node(b, 30, 0); // makes the boolean stale
        h.scene.invalidateCache();
        expect(h.r.beginDragLayerCache([moving])).toBe(true);
        h.scene.moveNode(moving, 60, 0);
        const frame = h.frame();
        expect(extent(frame, isRed)).toMatchObject({ x0: 70, x1: 89 });
        expect(extent(frame, isBlue)).toMatchObject({ x0: 100, x1: 174 });
    });

    it('are not used when text elsewhere flows along the dragged path', () => {
        const h = makeRenderer();
        noPage(h);
        const line: [number, number][] = [
            [0, 60],
            [190, 60],
        ];
        const path = addPath(h, line, false, { fills: [], strokes: [] });
        const text = addText(h, 0, 0, 'HHHH', 30);
        h.scene.setTextPath(text, path);
        h.scene.invalidateCache();
        const before = extent(h.frame(), isRed)!;
        h.r.beginDragLayerCache([path]);
        h.scene.moveNode(path, 0, 40);
        expect(extent(h.frame(), isRed)).toMatchObject({ y0: before.y0 + 40 });
    });
});

describe('effects', () => {
    it('keep the node’s blend mode', () => {
        const h = makeRenderer();
        addRect(h, 0, 0, 100, 100, RED);
        const top = addRect(h, 0, 0, 100, 100, BLUE);
        setStyle(h, top, { blend_mode: 1 });
        expect(h.frame().at(50, 50).slice(0, 3)).toEqual([0, 0, 0]);
        effects(h, top, [{ Blur: { radius: 0.5 } }]);
        expect(h.frame().at(50, 50).slice(0, 3)).toEqual([0, 0, 0]);
        // …and it doesn't stick to the next node.
        addRect(h, 0, 0, 100, 100, GREEN);
        expect(h.frame().at(50, 50).slice(0, 3)).toEqual([0, 255, 0]);
    });

    it.each<[string, object, boolean]>([
        ['a miter tip', { miter_limit: 20 }, false],
        ['a line-ending marker', {}, true],
    ])('do not clip %s', async (_name, extra, marker) => {
        const h = makeRenderer();
        const points: [number, number][] = [
            [40, 40],
            [100, 50],
            [40, 60],
        ];
        const id = addPath(h, points, false, { fills: [], strokes: [stroke(RED, 10, extra)] });
        if (marker) h.scene.setNodeMarker(id, 'start', 'circle');
        const measure = async () =>
            extent(
                await readPng(h.r.exportPNG(1, { x: 0, y: 0, w: 200, h: 100 })),
                (_r, _g, _b, a) => a > 100,
            )!;
        const plain = await measure();
        effects(h, id, [{ Blur: { radius: 0.01 } }]);
        const filtered = await measure();
        for (const side of ['x0', 'x1', 'y0', 'y1'] as const) {
            expect(Math.abs(filtered[side] - plain[side])).toBeLessThanOrEqual(1);
        }
    });

    it('free every filter but the one in use', () => {
        const h = makeRenderer();
        const id = addRect(h, 10, 10, 50, 50);
        const matrix = Array.from({ length: 20 }, (_, i) => (i % 6 === 0 ? 1 : 0));
        const count = () =>
            Object.entries(liveHandles())
                .filter(([label]) => /^(Image|Color)Filter/.test(label))
                .reduce((n, [, k]) => n + k, 0);
        const before = count();
        effects(h, id, [
            { Blur: { radius: 2 } },
            shadow(4),
            { ColorMatrix: { matrix, linear_rgb: true } },
        ]);
        h.frame();
        expect(count() - before).toBe(1);
    });
});

describe('images', () => {
    const image = (h: Harness, size: number, color: (x: number, y: number) => number[]) => {
        const img = h.engine.register_image(pngBytes(size, size, color), 'image/png');
        const id = h.engine.add_image(0, 0, size, size, img);
        h.scene.invalidateCache();
        return id;
    };

    it('average down when shrunk, rather than dropping thin lines', () => {
        const h = makeRenderer();
        image(h, 1024, (x) => (x % 16 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
        h.r.zoom = 1 / 16;
        h.scene.invalidateCache();
        const p = h.frame();
        let sum = 0;
        for (let x = 4; x < 60; x++) sum += p.at(x, 30)[0];
        expect(sum / 56).toBeGreaterThan(234); // 15 white pixels in 16 is 239
        expect(sum / 56).toBeLessThan(244);
    });

    it('blend', () => {
        const h = makeRenderer();
        addRect(h, 0, 0, 64, 64, RED);
        const id = image(h, 64, () => [0, 0, 255, 255]);
        setStyle(h, id, { blend_mode: 1 });
        expect(h.frame().at(30, 30).slice(0, 3)).toEqual([0, 0, 0]);
    });
});

describe('what an edit rebuilds', () => {
    const star = (h: Harness, i: number) => {
        const id = h.engine.add_star(10 + (i % 20) * 9, 10 + Math.floor(i / 20) * 9, 4, 2, 5);
        setStyle(h, id, { fills: [RED], strokes: [] });
        return id;
    };

    it('leaves the other nodes’ paths alone', () => {
        const h = makeRenderer();
        const ids = Array.from({ length: 50 }, (_, i) => star(h, i));
        h.frame();
        const before = made('new Path');
        setStyle(h, ids[0], { fills: [BLUE] });
        h.frame();
        expect(made('new Path') - before).toBeLessThanOrEqual(2);
    });

    it('is the path whose points changed, on undo too', () => {
        const h = makeRenderer();
        const square = (x: number) =>
            JSON.stringify([
                {
                    closed: true,
                    points: [
                        [x, 0],
                        [x + 30, 0],
                        [x + 30, 30],
                        [x, 30],
                    ].map(([a, b]) => ({ x: a, y: b, cp1: [a, b], cp2: [a, b] })),
                },
            ]);
        const id = h.engine.add_path(square(0));
        setStyle(h, id, { fills: [RED], strokes: [] });
        const first = extent(h.frame(), isRed);
        h.scene.updatePathPoints(id, square(80));
        const moved = extent(h.frame(), isRed);
        expect(moved).not.toEqual(first);
        h.scene.undo();
        expect(extent(h.frame(), isRed)).toEqual(first);
    });

    it('keeps gradients and effect filters it did not touch', () => {
        const h = makeRenderer();
        const a = addRect(h, 10, 10, 50, 50);
        const gradient = {
            gradient_type: 'Linear',
            stops: [
                { offset: 0, color: RED },
                { offset: 1, color: BLUE },
            ],
            start_x: 0,
            start_y: 0,
            end_x: 50,
            end_y: 0,
        };
        setStyle(h, a, { fills: [gradient] });
        effects(h, a, [{ Blur: { radius: 2 } }]);
        const b = addRect(h, 80, 10, 50, 50);
        h.frame();
        const count = () => made('Shader.MakeLinearGradient') + made('ImageFilter.MakeBlur');
        const before = count();
        setStyle(h, b, { fills: [GREEN] });
        h.frame();
        expect(count()).toBe(before);
    });

    it('does not pile up shaders over a long gradient drag', () => {
        const h = makeRenderer();
        const id = addRect(h, 10, 10, 50, 50);
        const before = liveHandles()['Shader.MakeLinearGradient'] ?? 0;
        for (let i = 0; i < 100; i++) {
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
                        end_x: 50 + i,
                        end_y: 0,
                    },
                ],
            });
            h.frame();
        }
        const after = liveHandles()['Shader.MakeLinearGradient'];
        expect(after - before).toBeLessThanOrEqual(35);
    });

    it('is only the nodes named, a running drag’s snapshots included', () => {
        const h = makeRenderer();
        const moving = star(h, 0);
        const still = star(h, 5);
        h.frame();
        h.r.beginDragLayerCache([moving]);
        const cull = vi.spyOn(h.scene, 'getPaintedNodes');
        h.r.invalidateNodeCaches([moving]);
        h.frame();
        expect(cull).toHaveBeenCalledTimes(1); // still dragging on the snapshots
        h.r.invalidateNodeCaches([still]);
        h.frame();
        expect(cull).toHaveBeenCalledTimes(1); // an ordinary frame
    });

    it('rasterizes each visible mesh once, however many there are', () => {
        const h = makeRenderer();
        const N = 15;
        for (let i = 0; i < N; i++) {
            const id = addRect(h, (i % 10) * 15, Math.floor(i / 10) * 15, 10, 10);
            const corner = (x: number, y: number) => ({
                x,
                y,
                color: { r: i / N, g: x / 10, b: y / 10, a: 1 },
                handles: {},
            });
            const vertices = [corner(0, 0), corner(10, 0), corner(0, 10), corner(10, 10)];
            setStyle(h, id, { fills: [{ rows: 1, cols: 1, vertices }] });
        }
        h.frame();
        const before = made('MakeVertices');
        expect(before).toBeGreaterThanOrEqual(N);
        for (let i = 0; i < 3; i++) {
            h.r.invalidateScenePicture();
            h.frame();
        }
        expect(made('MakeVertices')).toBe(before);
    });
});

it('reads a selected path’s outline once, not every frame', () => {
    const h = makeRenderer();
    const points = Array.from(
        { length: 200 },
        (_, i) => [100 + 80 * Math.cos(i), 70 + 60 * Math.sin(i)] as [number, number],
    );
    const id = addPath(h, points, true, { fills: [RED], strokes: [] });
    h.engine.select_node(id, false);
    h.r.inputManager = {
        ui: { activeTool: 'selection' },
        getEditingDimTarget: () => null,
        penSourceNodeId: null,
        editingNodeId: null,
        hoverNodeId: null,
        getSelectionFrame: () => null,
        getNodeLocalBounds: () => null,
    } as unknown as InputManager;
    h.frame();
    const reads = [
        vi.spyOn(h.scene, 'getResolvedSubpaths'),
        vi.spyOn(h.scene, 'getNodeGeometry'),
        vi.spyOn(h.scene, 'getNode'),
    ];
    for (let i = 1; i < 5; i++) {
        h.r.pan = { x: i, y: 0 };
        h.frame();
        h.scene.moveNode(id, 1, 0); // a drag changes no local geometry
        h.frame();
    }
    expect(reads.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
});

describe('lifecycle', () => {
    function busy() {
        const h = makeRenderer();
        const a = addRect(h, 10, 10, 50, 50);
        effects(h, a, [{ Blur: { radius: 2 } }]);
        addText(h, 10, 100, 'HH', 30, 1);
        const cells = Array.from({ length: 9 }, (_, i) => addRect(h, 80 + i * 9, 10, 8, 8));
        h.engine.group_nodes(JSON.stringify(cells));
        const img = h.engine.register_image(
            pngBytes(64, 64, () => [0, 0, 255, 255]),
            'image/png',
        );
        h.engine.add_image(80, 60, 20, 20, img);
        h.scene.invalidateCache();
        h.frame();
        return h;
    }

    it('destroy frees every handle, timer and listener', () => {
        const before = liveHandles();
        const listeners = windowListenerCount('resize');
        const h = busy();
        expect(pendingTimers()).toBeGreaterThan(0); // a sprite bake is due
        h.r.destroy();
        expect(pendingTimers()).toBe(0);
        expect(windowListenerCount('resize')).toBe(listeners);
        const left = leaked(before);
        // Typefaces CanvasKit's registerFont makes and keeps no handle to free.
        delete left['Typeface.MakeFreeTypeFaceFromData'];
        expect(left).toEqual({});
        h.r.onResize();
        expect(h.r.surface).toBeNull();
    });

    it('comes back after the GPU context is lost and restored', () => {
        const h = busy();
        flushTimers(); // bake the sprite
        const before = h.frame();
        const preventDefault = vi.fn();
        h.dispatch('webglcontextlost', { preventDefault });
        expect(preventDefault).toHaveBeenCalled(); // or it is never restored
        expect(h.r.surface).toBeNull();
        h.r.render();
        h.r.onResize();
        expect(h.r.surface).toBeNull();

        h.dispatch('webglcontextrestored');
        const after = h.frame();
        expect(extent(after, isRed)).toEqual(extent(before, isRed));
        expect(extent(after, isBlue)).toEqual(extent(before, isBlue));
    });
});
