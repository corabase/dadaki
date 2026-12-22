/** Path commands: pathfinders and compound paths inside groups, Join, outlining,
 *  and distances given in canvas units. */
import type { CanvasKit } from 'canvaskit-wasm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Engine } from '../engine/pkg/engine';
import { loadCanvasKit, loadEngine, polyline, setupInput } from '../test/input_test_harness';
import { alignSelection } from './align';
import { applyCrop, applyPathfinder, nodeToWorldPath } from './boolean_ops';
import { offsetPath } from './offset_path';
import { outlineStroke } from './outline_stroke';
import { computeSimplifiedSubpaths } from './simplify_path';
import { textNodeToSubpaths } from './text_outlines';
import { applyWidthProfile } from './width_profile';

vi.mock('./text_outlines', () => ({ textNodeToSubpaths: vi.fn() }));

let wasm: { memory: WebAssembly.Memory };
let ck: CanvasKit;
beforeAll(async () => {
    wasm = await loadEngine();
    ck = await loadCanvasKit();
});
const setup = () => setupInput(wasm, { ck });
const RED = { r: 1, g: 0, b: 0, a: 1 };
const BLUE = { r: 0, g: 0, b: 1, a: 1 };
const styled = (fills: unknown[], strokes: unknown[] = []) =>
    JSON.stringify({
        fills,
        strokes,
        opacity: 1,
        blend_mode: 0,
        fill_rule: 0,
        corner_radius: 0,
        effects: [],
    });
const stroke = (paint: unknown, width: number) => ({
    paint,
    width,
    cap: 0,
    join: 0,
    alignment: 'Center',
    miter_limit: 4,
    dash_array: [],
    dash_offset: 0,
});
/** Red behind, blue in front, overlapping — optionally in a group with a third. */
const pair = (grouped: boolean) => {
    const s = setup();
    const back = s.e.add_rect(0, 0, 100, 100);
    const front = s.e.add_rect(50, 0, 100, 100);
    s.e.set_node_style(back, styled([RED]));
    s.e.set_node_style(front, styled([BLUE]));
    const top = s.e.add_rect(500, 0, 50, 50);
    const g = grouped ? s.scene.groupNodes([back, front, top]) : -1;
    return { s, back, front, top, g };
};

describe('pathfinders pick the front shape by stacking, in a group too', () => {
    for (const grouped of [false, true]) {
        for (const flipped of [false, true]) {
            const how = `${grouped ? 'grouped' : 'at the root'}, clicked ${flipped ? 'front' : 'back'} first`;
            it(`Minus Back (${how})`, () => {
                const { s, back, front } = pair(grouped);
                const ids = flipped ? [front, back] : [back, front];
                const id = applyPathfinder(ck, s.scene, ids, 'minus-back')!;
                expect(s.bounds(id)).toEqual([100, 0, 150, 100]);
                expect(s.scene.getNodeStyle(id)!.fills[0]).toMatchObject(BLUE);
            });
            it(`Crop (${how})`, () => {
                const { s, back, front, top, g } = pair(grouped);
                const ids = flipped ? [front, back] : [back, front];
                const out = applyCrop(ck, s.scene, ids)!;
                expect(out.length).toBe(1);
                expect(s.bounds(out[0])).toEqual([50, 0, 100, 100]);
                expect(s.scene.getNodeStyle(out[0])!.fills[0]).toMatchObject(RED);
                const siblings = grouped ? s.scene.getNodeChildren(g) : s.scene.getRootNodes();
                expect(Array.from(siblings)).toEqual([out[0], top]);
            });
        }
    }
});

describe('compound paths', () => {
    it('take the bottom shape’s fill whatever the click order', () => {
        const { s, back, front } = pair(false);
        s.select(front, back);
        s.input.makeCompoundPath();
        expect(s.scene.getNodeStyle(s.selection()[0])!.fills[0]).toMatchObject(RED);
    });
    it('count a member selected along with its group once', () => {
        const { s, back, g } = pair(true);
        s.select(g, back);
        s.input.makeCompoundPath();
        expect(s.roots()).toEqual([g]);
        expect(s.scene.getNode(g)!.node_type).toBe('Group');
    });
    it('are released where they stood', () => {
        const { s, back, front, top, g } = pair(true);
        s.select(back, front);
        s.input.makeCompoundPath();
        s.input.releaseCompoundPath();
        const pieces = s.selection();
        expect(pieces.length).toBe(2);
        expect(Array.from(s.scene.getNodeChildren(g))).toEqual([...pieces, top]);
    });
});

it('Join connects the two nearest ends', () => {
    const s = setup();
    const a = s.e.add_path(
        polyline([
            [0, 0],
            [100, 0],
        ]),
    );
    const b = s.e.add_path(
        polyline([
            [200, 0],
            [110, 0],
        ]),
    );
    s.select(a, b);
    s.input.joinSelectedPaths();
    const xs = s.anchors(a).map(([x]) => x);
    expect(xs).toEqual([0, 100, 110, 200]);
});

describe('Outline Stroke with several strokes', () => {
    const strokes = [stroke(RED, 20), stroke(BLUE, 6)];
    it('keeps every one, in paint order', () => {
        const s = setup();
        const a = s.e.add_path(
            polyline([
                [0, 0],
                [100, 0],
            ]),
        );
        s.e.set_node_style(a, styled([], strokes));
        const undo = s.undoLen();
        const ids = outlineStroke(ck, s.scene, a);
        expect(s.undoLen()).toBe(undo + 1);
        expect(ids[0]).toBe(a);
        expect(s.roots()).toEqual(ids);
        expect(ids.map((i) => s.scene.getNodeStyle(i)!.fills[0])).toMatchObject([RED, BLUE]);
        expect(ids.map((i) => s.bounds(i))).toEqual([
            [0, -10, 100, 10],
            [0, -3, 100, 3],
        ]);
    });
    it('Flatten groups them over the fill', async () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        s.e.set_node_style(a, styled([BLUE], strokes));
        s.select(a);
        await s.input.flattenSelection();
        const kids = Array.from(s.scene.getNodeChildren(s.selection()[0]));
        expect(kids.map((i) => s.scene.getNodeStyle(i)!.fills[0])).toMatchObject([BLUE, RED, BLUE]);
    });
});

it('Flatten and Outline Stroke leave a shape at its own depth', async () => {
    const GREEN = { r: 0, g: 1, b: 0, a: 1 };
    const strokes = [stroke(RED, 20), stroke(BLUE, 6), stroke(GREEN, 2)];
    for (const grouped of [false, true]) {
        for (const fills of [[], [BLUE]]) {
            const s = setup();
            const [below, a, above] = [0, 10, 20].map((x) => s.e.add_rect(x, 0, 100, 100));
            s.e.set_node_style(a, styled(fills, strokes));
            const g = grouped ? s.scene.groupNodes([below, a, above]) : -1;
            s.select(a);
            await s.input.flattenSelection();
            const [out] = s.selection();
            const siblings = grouped ? Array.from(s.scene.getNodeChildren(g)) : s.roots();
            expect(siblings).toEqual([below, out, above]);
            const paints = Array.from(s.scene.getNodeChildren(out)).map(
                (i) => s.scene.getNodeStyle(i)!.fills[0],
            );
            expect(paints).toMatchObject([...fills, RED, BLUE, GREEN]);
        }
    }
});

describe('distances are canvas distances on a scaled node', () => {
    /** The same artwork on canvas, stored `scale` times smaller. */
    const at = (scale: number, pts: [number, number][], closed = false) => {
        const s = setup();
        const id = s.e.add_path(
            polyline(
                pts.map(([x, y]) => [x / scale, y / scale]),
                closed,
            ),
        );
        s.scene.setNodeScale(id, scale, scale);
        return { s, id };
    };
    it('Simplify removes the same points', () => {
        const wave = Array.from({ length: 80 }, (_, i): [number, number] => [
            i * 5,
            Math.sin(i / 4) * 30,
        ]);
        const count = (scale: number) => {
            const { s, id } = at(scale, wave);
            return computeSimplifiedSubpaths(s.scene, id, 2)![0].points.length;
        };
        expect(count(10)).toBe(count(1));
    });
    it('Offset grows by the same amount', () => {
        for (const scale of [1, 5]) {
            const { s, id } = at(
                scale,
                [
                    [0, 0],
                    [100, 0],
                    [100, 100],
                    [0, 100],
                ],
                true,
            );
            const [x0, y0, x1, y1] = s.bounds(id);
            const b = s.bounds(offsetPath(ck, s.scene, id, 10)!);
            [x0 - 10, y0 - 10, x1 + 10, y1 + 10].forEach((v, i) => {
                expect(b[i]).toBeCloseTo(v, 0);
            });
        }
    });
});

it('Create Outlines on several texts is one undo step', async () => {
    vi.mocked(textNodeToSubpaths).mockResolvedValue(
        JSON.parse(
            polyline(
                [
                    [0, 0],
                    [10, 0],
                    [10, 10],
                ],
                true,
            ),
        ),
    );
    const s = setup();
    const a = s.scene.addText(0, 0, 'a', 20);
    const b = s.scene.addText(0, 50, 'b', 20);
    s.select(a, b);
    s.key('o', { metaKey: true, shiftKey: true });
    await vi.waitFor(() => expect(s.scene.getNode(b)!.node_type).toBe('Path'));
    s.scene.undo();
    expect([a, b].map((i) => s.scene.getNode(i)!.node_type)).toEqual(['Text', 'Text']);
});

it('aligning a group member with its own group moves it once', () => {
    const s = setup();
    const a = s.e.add_rect(100, 0, 50, 50);
    const b = s.e.add_rect(300, 0, 50, 50);
    const g = s.scene.groupNodes([a, b]);
    const left = s.e.add_rect(0, 200, 50, 50);
    alignSelection(s.scene, [g, a, left], 'left');
    expect(s.bounds(a)).toEqual([0, 0, 50, 50]);
});

describe('outlining text while its font is still loading', () => {
    const SHAPE = JSON.parse(
        polyline(
            [
                [0, 0],
                [10, 0],
                [10, 10],
            ],
            true,
        ),
    );
    /** Start `run` on texts a and b, let `meanwhile` happen, then deliver fonts. */
    const during = async (
        run: 'createOutlines' | 'flattenSelection',
        meanwhile: (s: ReturnType<typeof setup>, a: number, b: number) => void,
    ) => {
        const s = setup();
        const a = s.scene.addText(0, 0, 'a', 20);
        const b = s.scene.addText(0, 50, 'b', 20);
        s.select(a, b);
        let deliver = () => {};
        const loaded = new Promise<void>((r) => {
            deliver = r;
        });
        vi.mocked(textNodeToSubpaths).mockImplementation(() => loaded.then(() => SHAPE));
        const done = run === 'flattenSelection' ? s.input[run]() : s.input[run](a, b);
        meanwhile(s, a, b);
        deliver();
        await done;
        const type = (id: number) => s.scene.getNode(id)?.node_type;
        return { s, a, b, type };
    };

    for (const run of ['createOutlines', 'flattenSelection'] as const) {
        it(`${run} leaves another document alone`, async () => {
            const { s, a, b, type } = await during(run, (s) => {
                s.scene.engine = new Engine();
                s.e.add_text(0, 0, 'other', 20);
                s.e.add_rect(0, 0, 30, 30);
                s.scene.invalidateCache();
            });
            expect([type(a), type(b)]).toEqual(['Text', 'Rect']);
            expect(s.selection()).toEqual([]);
        });
        it(`${run} skips a text that was edited, converts the rest`, async () => {
            const { type, a, b } = await during(run, (s, a) => {
                s.scene.setTextContent(a, 'edited', 20);
            });
            expect([type(a), type(b)]).toEqual(['Text', 'Path']);
        });
        it(`${run} skips a text that was deleted or already converted`, async () => {
            const { s, a, b, type } = await during(run, (s, a, b) => {
                s.scene.removeNodes([a]);
                s.scene.replaceGeometryWithPath(
                    b,
                    JSON.parse(
                        polyline([
                            [0, 0],
                            [99, 0],
                        ]),
                    ),
                );
            });
            expect([type(a), type(b)]).toEqual([undefined, 'Path']);
            expect(s.scene.getNodeGeometry(b)!.Path!.subpaths[0].points.length).toBe(2);
            expect(s.selection()).not.toContain(a);
        });
    }
});

describe('a Boolean Group', () => {
    it('is not made from a group and its own member', () => {
        const { s, back, front, g } = pair(true);
        expect(s.scene.makeBooleanGroup(ck, [g, front], 'union')).toBe(-1);
        expect(s.scene.getNodeParent(front)).toBe(g);
        expect(s.scene.getNodeParent(back)).toBe(g);
    });
});

describe('a width profile', () => {
    const line = (y: number): [number, number][] => [
        [0, y],
        [100, y],
    ];
    const pathOf = (...subs: string[]) => JSON.stringify(subs.flatMap((j) => JSON.parse(j)));

    it('keeps every line of the path, and a closed one hollow', () => {
        const s = setup();
        const square = polyline(
            [
                [0, 200],
                [100, 200],
                [100, 300],
                [0, 300],
            ],
            true,
        );
        const id = s.e.add_path(pathOf(polyline(line(0)), polyline(line(50)), square));
        s.e.set_node_style(id, styled([], [stroke(RED, 10)]));
        expect(applyWidthProfile(ck, s.scene, id, 'bulge')).toBe(true);
        const path = nodeToWorldPath(ck, s.scene, id)!;
        const filled = [
            [50, 0],
            [50, 50],
            [50, 203],
            [97, 250],
            [50, 25], // between the lines
            [50, 250], // inside the square
        ].map(([x, y]) => path.contains(x, y));
        path.delete();
        expect(filled).toEqual([true, true, true, true, false, false]);
        s.scene.undo();
        expect(s.scene.getNodeGeometry(id)!.Path!.subpaths).toHaveLength(3);
    });

    it('paints with the stroke, gradient or not', () => {
        const s = setup();
        const id = s.e.add_path(polyline(line(0)));
        const gradient = {
            gradient_type: 'Linear',
            start_x: 0,
            start_y: 0,
            end_x: 100,
            end_y: 0,
            stops: [
                { offset: 0, color: RED },
                { offset: 1, color: BLUE },
            ],
        };
        s.e.set_node_style(id, styled([BLUE], [stroke(gradient, 10)]));
        applyWidthProfile(ck, s.scene, id, 'taper-both');
        expect(s.scene.getNodeStyle(id)!.fills).toMatchObject([gradient]);
    });
});
