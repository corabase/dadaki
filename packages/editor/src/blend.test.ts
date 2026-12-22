/** Blend: the shapes in between keep their outline, paint, stroke and place. */
import type { CanvasKit } from 'canvaskit-wasm';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCanvasKit, loadEngine, setupInput } from '../test/input_test_harness';
import { blendNodes } from './blend';
import type { Gradient } from './types';

let wasm: { memory: WebAssembly.Memory };
let ck: CanvasKit;
beforeAll(async () => {
    wasm = await loadEngine();
    ck = await loadCanvasKit();
});

type S = ReturnType<typeof setupInput>;
const setup = () => setupInput(wasm, { ck });
const RED = { r: 1, g: 0, b: 0, a: 1 };
const BLUE = { r: 0, g: 0, b: 1, a: 1 };
const style = (fills: unknown[], strokes: unknown[] = []) =>
    JSON.stringify({
        fills,
        strokes,
        opacity: 1,
        blend_mode: 0,
        fill_rule: 0,
        corner_radius: 0,
        effects: [],
    });
/** SVG order: x' = ax + cy + e, y' = bx + dy + f. */
const place = (s: S, id: number, [a, b, c, d, e, f]: number[]) =>
    s.scene.setNodeTransform(id, [a, b, 0, c, d, 0, e, f, 1]);
const between = (s: S, group: number) => Array.from(s.scene.getNodeChildren(group)).slice(1, -1);
const world = (s: S, id: number, x: number, y: number) => {
    const t = s.scene.getTransform(id);
    return [t[0] * x + t[1] * y + t[2], t[3] * x + t[4] * y + t[5]];
};
const areaOf = (s: S, id: number) => {
    const pts = s.scene.getResolvedSubpaths(id)[0].points.map((p) => world(s, id, p.x, p.y));
    let sum = 0;
    pts.forEach(([x, y], i) => {
        const [nx, ny] = pts[(i + 1) % pts.length];
        sum += x * ny - nx * y;
    });
    return Math.abs(sum / 2);
};

describe('the outlines in between', () => {
    it.each<[string, number[]]>([
        ['as drawn', [1, 0, 0, 1, 300, 0]],
        ['mirrored', [-1, 0, 0, 1, 400, 0]],
        ['turned a quarter', [0, 1, -1, 0, 400, 0]],
        ['turned halfway', [-1, 0, 0, -1, 400, 100]],
    ])('of a square and the same square %s are that square', (_name, m) => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        const b = s.e.add_rect(0, 0, 100, 100);
        place(s, b, m);
        const mids = between(s, blendNodes(ck, s.scene, a, b, 3)!);
        expect(mids).toHaveLength(3);
        for (const id of mids) {
            // Sampling cuts the corners a little.
            expect(areaOf(s, id)).toBeGreaterThan(9600);
            expect(areaOf(s, id)).toBeLessThan(10100);
        }
        const [x0, , x1] = s.bounds(mids[1]);
        expect((x0 + x1) / 2).toBeCloseTo(200, 0);
    });

    it('of a square and a circle lie between the two in size', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        const b = s.e.add_ellipse(350, 50, 50, 50);
        const areas = between(s, blendNodes(ck, s.scene, a, b, 3)!).map((id) => areaOf(s, id));
        for (const v of areas) {
            expect(v).toBeGreaterThan(7700);
            expect(v).toBeLessThan(10000);
        }
        expect(areas).toEqual([...areas].sort((p, q) => q - p));
    });
});

describe('the paint in between', () => {
    it('keeps the gradient on the shape, and the stroke as wide as it was', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        const b = s.e.add_rect(600, 0, 400, 400);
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
        const stroke = {
            paint: BLUE,
            width: 10,
            cap: 0,
            join: 0,
            alignment: 'Center',
            miter_limit: 4,
            dash_array: [],
            dash_offset: 0,
        };
        s.e.set_node_style(a, style([gradient], [stroke]));
        place(s, a, [2, 0, 0, 2, 0, 0]);
        const [mid] = between(s, blendNodes(ck, s.scene, a, b, 1)!);
        expect(s.bounds(mid).map(Math.round)).toEqual([300, 0, 600, 300]);
        const st = s.scene.getNodeStyle(mid)!;
        const g = st.fills[0] as Gradient;
        expect(world(s, mid, g.start_x, g.start_y)[0]).toBeCloseTo(300, 0);
        expect(world(s, mid, g.end_x, g.end_y)[0]).toBeCloseTo(600, 0);
        const t = s.scene.getTransform(mid);
        expect(st.strokes[0].width * Math.hypot(t[0], t[3])).toBeCloseTo(20);
    });
});

describe('where the blend goes', () => {
    it('stays in the group both shapes are in, in the right place', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        const b = s.e.add_rect(300, 0, 100, 100);
        const other = s.e.add_rect(0, 300, 20, 20);
        const outer = s.scene.groupNodes([a, b, other]);
        place(s, outer, [0, 2, -2, 0, 500, 50]);
        const [pa, pb] = [s.bounds(a), s.bounds(b)];
        const g = blendNodes(ck, s.scene, a, b, 1)!;
        expect(s.scene.getNodeParent(g)).toBe(outer);
        expect([s.bounds(a), s.bounds(b)]).toEqual([pa, pb]);
        const [mid] = between(s, g);
        s.bounds(mid).forEach((v, i) => {
            expect(Math.abs(v - (pa[i] + pb[i]) / 2)).toBeLessThan(0.5);
        });
        s.scene.undo();
        expect(Array.from(s.scene.getNodeChildren(outer))).toEqual([a, b, other]);
    });

    it('leaves the front shape in front, whichever was clicked first', () => {
        const s = setup();
        const back = s.e.add_rect(0, 0, 100, 100);
        const front = s.e.add_rect(50, 0, 100, 100);
        const g = blendNodes(ck, s.scene, front, back, 2)!;
        const kids = Array.from(s.scene.getNodeChildren(g));
        expect([kids[0], kids.at(-1)]).toEqual([back, front]);
    });
});
