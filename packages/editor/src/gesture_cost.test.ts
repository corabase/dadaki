/** Work per pointer event must not grow with a group's size any faster than it
 *  has to. Counted in calls rather than timed, so a busy machine can't fail it. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadEngine, setupInput } from '../test/input_test_harness';
import { distributeSelection } from './align';

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});

const grid = (n: number) => {
    const s = setupInput(wasm);
    const ids = Array.from({ length: n }, (_, i) =>
        s.e.add_rect((i % 10) * 30, Math.floor(i / 10) * 30, 20, 20),
    );
    return { s, ids, g: s.scene.groupNodes(ids) };
};

describe('hovering with a group selected', () => {
    it('measures the group once, not on every mouse move', () => {
        const { s, g, ids } = grid(50);
        s.select(g);
        s.move(5, 5);
        const measure = vi.spyOn(s.scene, 'getNodeGeometry');
        for (let i = 0; i < 10; i++) s.move(6 + i, 6);
        expect(measure.mock.calls.length).toBeLessThan(5);
        // ...but does notice when it changes.
        const w = s.input.getSelectionFrame()!.w;
        s.scene.moveNode(ids[0], -100, 0);
        expect(s.input.getSelectionFrame()!.w).toBeCloseTo(w + 100, 1);
        s.scene.undo();
        s.select(g);
        s.scene.moveNode(ids[9], 50, 0);
        expect(s.input.getSelectionFrame()!.w).not.toBeCloseTo(w + 100, 1);
    });
});

describe('transforming many members of one group', () => {
    /** Per-node geometry calls made outside a batch. */
    const unbatched = (s: ReturnType<typeof setupInput>) => {
        let depth = 0;
        let count = 0;
        const batch = s.scene.batchTransforms.bind(s.scene);
        vi.spyOn(s.scene, 'batchTransforms').mockImplementation((fn) =>
            batch(() => {
                depth++;
                fn();
                depth--;
            }),
        );
        for (const m of [
            'set_node_transform_matrix',
            'resize_node',
            'move_node',
            'move_nodes',
        ] as const) {
            const real = s.e[m].bind(s.e) as (...a: unknown[]) => void;
            (s.e as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => {
                if (depth === 0) count++;
                real(...a);
            };
        }
        return () => count;
    };

    it('a drag, a rotation and a resize each batch their edits', () => {
        for (const run of ['move', 'rotate', 'resize'] as const) {
            const { s, ids } = grid(50);
            s.select(...ids);
            const [x0, y0, x1, y1] = [0, 0, 290, 140];
            const count = unbatched(s);
            const at = run === 'move' ? [10, 10] : run === 'rotate' ? [x1 + 10, y1 + 10] : [x1, y1];
            s.down(at[0], at[1]);
            for (let i = 1; i <= 4; i++) s.move(at[0] + i * 10, at[1] + i * 10, { metaKey: true });
            s.up(at[0] + 40, at[1] + 40, { metaKey: true });
            expect(count(), run).toBeLessThan(12);
            if (run === 'resize') {
                expect(s.bounds(ids[0])[0]).toBeCloseTo(x0, 1);
                expect(s.bounds(ids[0])[1]).toBeCloseTo(y0, 1);
                expect(s.bounds(ids[49])[2]).toBeCloseTo(x1 + 40, 1);
                expect(s.bounds(ids[49])[3]).toBeCloseTo(y1 + 40, 1);
            }
            if (run === 'move') expect(s.bounds(ids[49])).toEqual([310, 160, 330, 180]);
        }
    });

    it('distribute moves them all in one call', () => {
        const { s, ids } = grid(10);
        for (const i of [3, 4, 5]) s.scene.moveNode(ids[i], i, 0);
        const count = unbatched(s);
        distributeSelection(s.scene, ids, 'h');
        expect(count()).toBe(1);
        expect(s.bounds(ids[4])[0]).toBeCloseTo(120, 1);
    });
});
