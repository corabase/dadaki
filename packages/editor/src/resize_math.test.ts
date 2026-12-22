/** Resizing: rotated members, handles dragged past the far edge, straight lines. */
import { beforeAll, describe, expect, it } from 'vitest';
import { type HarnessOptions, loadEngine, polyline, setupInput } from '../test/input_test_harness';

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
const setup = (o?: HarnessOptions) => setupInput(wasm, o);

const localSize = (s: ReturnType<typeof setup>, id: number) => {
    const r = s.scene.getNodeGeometry(id)!.Rect!;
    return [r.width, r.height];
};

describe('resizing several shapes, one of them rotated', () => {
    for (const [deg, w, h] of [
        [45, 100, 100],
        [90, 200, 50],
        [30, 120, 60],
    ]) {
        it(`a 1px drag barely changes a ${w}×${h} shape turned ${deg}°`, () => {
            const s = setup();
            const a = s.e.add_rect(100, 100, 100, 100);
            const b = s.e.add_rect(300, 100, w, h);
            s.scene.setNodeRotation(b, deg);
            const before = s.bounds(b);
            s.select(a, b);
            const se = s.handle('se');
            s.drag(se.x, se.y, se.x + 1, se.y + 1, { metaKey: true });
            const [lw, lh] = localSize(s, b);
            expect(Math.abs(lw - w)).toBeLessThan(2);
            expect(Math.abs(lh - h)).toBeLessThan(2);
            s.bounds(b).forEach((v, i) => {
                expect(Math.abs(v - before[i])).toBeLessThan(2.5);
            });
        });
    }

    it('scales a quarter-turned shape exactly', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 100, 100);
        const b = s.e.add_rect(200, 0, 200, 50);
        s.scene.setNodeRotation(b, 90);
        const [x0, y0, x1, y1] = s.bounds(b);
        s.select(a, b);
        const f = s.scene.getNodeBounds(a);
        const se = s.handle('se');
        const nw = s.handle('nw');
        expect(f.length).toBe(4);
        // Double the width of the whole selection, leave the height.
        s.drag(se.x, se.y, se.x + (se.x - nw.x), se.y, { metaKey: true });
        const [lw, lh] = localSize(s, b);
        expect(lw).toBeCloseTo(200, 1); // runs down the canvas: unchanged
        expect(lh).toBeCloseTo(100, 1); // runs across it: doubled
        const at = (x: number) => nw.x + (x - nw.x) * 2;
        const want = [at(x0), y0, at(x1), y1];
        s.bounds(b).forEach((v, i) => {
            expect(v).toBeCloseTo(want[i], 0);
        });
    });
});

describe('a handle dragged past the opposite edge', () => {
    it('stops there instead of pushing the shape along', () => {
        const s = setup();
        const a = s.e.add_rect(200, 200, 100, 100);
        s.select(a);
        const w = s.handle('w');
        s.drag(w.x, w.y, 500, w.y, { metaKey: true });
        expect(s.bounds(a)).toEqual([299, 200, 300, 300]);
    });

    it('does the same on a rotated shape', () => {
        const s = setup();
        const a = s.e.add_rect(200, 200, 100, 100);
        s.scene.setNodeRotation(a, 90);
        s.select(a);
        const w = s.handle('w');
        const e = s.handle('e');
        s.drag(w.x, w.y, w.x + (e.x - w.x) * 3, w.y + (e.y - w.y) * 3, { metaKey: true });
        const e2 = s.handle('e');
        expect(e2.x).toBeCloseTo(e.x, 1);
        expect(e2.y).toBeCloseTo(e.y, 1);
    });

    it('collapses about the centre with Alt', () => {
        const s = setup();
        const a = s.e.add_rect(200, 200, 100, 100);
        s.select(a);
        const w = s.handle('w');
        s.drag(w.x, w.y, 400, w.y, { metaKey: true, altKey: true });
        const [x0, , x1] = s.bounds(a);
        expect((x0 + x1) / 2).toBeCloseTo(250, 1);
        expect(x1 - x0).toBeCloseTo(1, 1);
    });
});

describe('resizing a straight line', () => {
    const horizontal = () => {
        const s = setup();
        const a = s.e.add_path(
            polyline([
                [100, 100],
                [300, 100],
            ]),
        );
        s.select(a);
        return { s, a };
    };
    it('a corner drag lengthens it and leaves it where it is', () => {
        const { s, a } = horizontal();
        const h = s.handle('se');
        s.drag(h.x, h.y, h.x + 50, h.y + 40, { metaKey: true });
        expect(s.bounds(a)).toEqual([100, 100, 350, 100]);
    });
    it('Shift does not collapse it', () => {
        const { s, a } = horizontal();
        const h = s.handle('se');
        s.drag(h.x, h.y, h.x + 50, h.y + 40, { metaKey: true, shiftKey: true });
        expect(s.bounds(a)).toEqual([100, 100, 350, 100]);
    });
});
