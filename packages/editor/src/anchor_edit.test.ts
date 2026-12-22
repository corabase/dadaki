/** Dragging and picking anchors in node editing. */
import { beforeAll, describe, expect, it } from 'vitest';
import { type HarnessOptions, loadEngine, polyline, setupInput } from '../test/input_test_harness';

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
const setup = (o?: HarnessOptions) => setupInput(wasm, o);

const SQUARE = polyline(
    [
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
    ],
    true,
);
const pts = (s: ReturnType<typeof setup>, id: number) => s.anchors(id);

describe('dragging an anchor', () => {
    it('Shift-pressing a selected anchor deselects it and drags nothing', () => {
        const s = setup({ tool: 'direct' });
        const a = s.e.add_path(SQUARE);
        s.click(50, 50);
        s.click(0, 0);
        s.click(100, 0, { shiftKey: true });
        const before = pts(s, a);
        s.down(100, 0, { shiftKey: true });
        for (let i = 1; i <= 5; i++) s.move(100 + i * 4, 0, { shiftKey: true });
        s.up(120, 0, { shiftKey: true });
        expect(pts(s, a)).toEqual(before);
        expect([...s.input.selectedPoints]).toEqual(['0:0']);
    });

    it('snaps to other artwork', () => {
        const s = setup({ tool: 'direct' });
        const a = s.e.add_path(SQUARE);
        s.e.add_rect(200, -300, 100, 800);
        s.click(50, 50);
        s.down(100, 0);
        s.move(150, 0);
        s.move(197, 0);
        expect(s.input.activeSnapGuides.length).toBeGreaterThan(0);
        s.up(197, 0);
        expect(pts(s, a)[1][0]).toBeCloseTo(200, 3);
    });

    it('does not jump to the pointer, or move at all for a tremor', () => {
        const s = setup({ tool: 'direct' });
        const a = s.e.add_path(SQUARE);
        s.click(50, 50);
        s.primeRedo(a);
        if (s.input.editingNodeId === null) s.click(50, 50);
        s.down(5, 0);
        s.move(6, 0);
        s.up(6, 0);
        expect(pts(s, a)[0]).toEqual([0, 0]);
        expect(s.redoLen()).toBe(1);

        s.down(5, 0);
        s.move(-35, 0, { metaKey: true });
        s.up(-35, 0, { metaKey: true });
        expect(pts(s, a)[0]).toEqual([-40, 0]);
    });

    it('Alt pulls a handle by the same screen distance at any zoom', () => {
        for (const zoom of [1, 20]) {
            const s = setup({ tool: 'direct', zoom });
            const k = 400 / zoom;
            const a = s.e.add_path(
                polyline(
                    [
                        [0, 0],
                        [k, 0],
                        [k, k],
                        [0, k],
                    ],
                    true,
                ),
            );
            s.click(k / 2, k / 2);
            s.drag(0, 0, 50 / zoom, 0, { altKey: true });
            const p = s.scene.getNodeGeometry(a)!.Path!.subpaths[0].points[0];
            expect((p.cp2[0] - p.x) * zoom).toBeCloseTo(50, 2);
        }
    });
});

describe('the point marquee', () => {
    it('leaves the shape selection alone', () => {
        const s = setup({ tool: 'direct' });
        const a = s.e.add_path(SQUARE);
        s.e.add_rect(120, 0, 50, 50);
        s.click(50, 50);
        s.drag(-20, -20, 140, 20);
        expect(s.selection()).toEqual([a]);
        expect(s.input.selectedPoints.size).toBe(2);
        s.drag(300, 300, 400, 400); // over nothing
        expect(s.selection()).toEqual([a]);
    });

    it('with Shift, lets points go again as it shrinks but keeps the earlier ones', () => {
        const s = setup({ tool: 'direct' });
        s.e.add_path(SQUARE);
        s.click(50, 50);
        s.click(100, 100);
        s.down(-20, -20, { shiftKey: true });
        s.move(130, 130, { shiftKey: true });
        expect(s.input.selectedPoints.size).toBe(4);
        s.move(20, 20, { shiftKey: true });
        s.up(20, 20, { shiftKey: true });
        expect([...s.input.selectedPoints].sort()).toEqual(['0:0', '0:2']);
    });
});

it('Average Points works along the canvas axes on a rotated shape', () => {
    const s = setup({ tool: 'direct' });
    const a = s.e.add_path(
        polyline(
            [
                [0, 0],
                [200, 0],
                [200, 100],
                [0, 100],
            ],
            true,
        ),
    );
    s.scene.setNodeRotation(a, 90);
    s.click(100, 50);
    s.input.selectedPoints = new Set(['0:0', '0:2']);
    const world = () => [0, 2].map((i) => pts(s, a)[i]);
    const before = world();
    s.input.averageSelectedPoints('h');
    const after = world();
    expect(after[0][1]).toBeCloseTo(after[1][1], 2); // on one horizontal line
    expect(after[0][0]).toBeCloseTo(before[0][0], 2);
    expect(after[1][0]).toBeCloseTo(before[1][0], 2);
});
