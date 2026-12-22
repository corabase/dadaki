/** What a gesture or command may act on: groups, locked artwork, members selected
 *  along with their group, and what is close enough to the pointer to be hit. */
import { beforeAll, describe, expect, it } from 'vitest';
import { type HarnessOptions, loadEngine, polyline, setupInput } from '../test/input_test_harness';

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
const setup = (o?: HarnessOptions) => setupInput(wasm, o);

const group = (s: ReturnType<typeof setup>) => {
    const a = s.e.add_rect(0, 0, 100, 100);
    const b = s.e.add_rect(200, 0, 100, 100);
    return { a, b, g: s.scene.groupNodes([a, b]) };
};

describe('a group is never turned into a path', () => {
    it('by Direct Selection on a Boolean Group', () => {
        const s = setup();
        const { g } = group(s);
        s.e.set_boolean_op(g, 0);
        s.input.enterPathEditMode(g);
        expect(s.scene.getNode(g)!.node_type).toBe('Group');
        expect(s.input.editingNodeId).toBeNull();
    });

    it('by Join, which also leaves unjoinable shapes and redo alone', () => {
        const s = setup();
        const one = group(s);
        const r = s.scene.addRect(500, 0, 50, 50);
        s.primeRedo(r);
        s.select(one.g, r);
        s.input.joinSelectedPaths();
        expect(s.scene.getNode(one.g)!.node_type).toBe('Group');
        expect(s.scene.getNode(r)!.node_type).toBe('Rect');
        expect(s.redoLen()).toBe(1);
    });

    it('by Scissors', () => {
        const s = setup({ tool: 'scissors' });
        const { g } = group(s);
        s.e.set_boolean_op(g, 0);
        s.click(50, 50);
        expect(s.scene.getNode(g)!.node_type).toBe('Group');
    });
});

describe('Scissors on a rectangle', () => {
    it('in the middle: no cut, still a rectangle, redo survives', () => {
        const s = setup({ tool: 'scissors' });
        const r = s.scene.addRect(0, 0, 200, 200);
        s.primeRedo(r);
        s.click(100, 100);
        expect(s.scene.getNode(r)!.node_type).toBe('Rect');
        expect(s.redoLen()).toBe(1);
    });

    it('on an edge: one undo step for the conversion and the cut', () => {
        const s = setup({ tool: 'scissors' });
        const r = s.scene.addRect(0, 0, 200, 200);
        const undo = s.undoLen();
        s.click(100, 0);
        expect(s.scene.getNode(r)!.node_type).toBe('Path');
        expect(s.undoLen()).toBe(undo + 1);
        s.scene.undo();
        expect(s.scene.getNode(r)!.node_type).toBe('Rect');
    });

    it('on an image: nothing', () => {
        const s = setup({ tool: 'scissors' });
        const r = s.scene.addRect(500, 500, 10, 10);
        const i = s.e.add_image(0, 0, 200, 200, 1);
        s.primeRedo(r);
        s.click(100, 0);
        expect(s.scene.getNode(i)!.node_type).toBe('Image');
        expect(s.redoLen()).toBe(1);
    });
});

describe('locked artwork selected from the Objects panel', () => {
    const locked = () => {
        const s = setup();
        const a = s.e.add_rect(100, 100, 100, 100);
        s.e.set_node_locked(a, true);
        s.select(a);
        return { s, a };
    };
    it('cannot be resized, rotated or rounded', () => {
        for (const [x, y] of [
            [200, 200],
            [210, 210],
            [112, 112],
        ]) {
            const { s, a } = locked();
            const transform = Array.from(s.scene.getTransform(a));
            s.drag(x, y, 150, 260);
            expect(s.bounds(a)).toEqual([100, 100, 200, 200]);
            expect(Array.from(s.scene.getTransform(a))).toEqual(transform);
            expect(s.scene.getNodeStyle(a)!.corner_radius).toBe(0);
        }
    });
    it('cannot be deleted or node-edited', () => {
        const { s, a } = locked();
        s.key('Delete');
        expect(s.roots()).toEqual([a]);
        s.input.enterPathEditMode(a);
        expect(s.input.editingNodeId).toBeNull();
        expect(s.scene.getNode(a)!.node_type).toBe('Rect');
    });
    it('stays when it is deleted along with unlocked shapes', () => {
        const { s, a } = locked();
        const b = s.e.add_rect(400, 0, 50, 50);
        s.select(a, b);
        s.key('Delete');
        expect(s.roots()).toEqual([a]);
    });
});

describe('a group selected together with one of its members', () => {
    it('is dragged and nudged once', () => {
        const s = setup();
        const { a, g } = group(s);
        s.select(g, a);
        s.drag(50, 50, 100, 50, { metaKey: true });
        expect(s.bounds(a)).toEqual([50, 0, 150, 100]);
        expect(s.selection().sort()).toEqual([g, a].sort());
        s.key('ArrowRight', { shiftKey: true });
        expect(s.bounds(a)).toEqual([60, 0, 160, 100]);
    });
    it('is flipped once', () => {
        const s = setup();
        const { a, b, g } = group(s);
        s.select(g, a);
        s.input.flipSelection('h');
        expect(s.bounds(a)).toEqual([200, 0, 300, 100]);
        expect(s.bounds(b)).toEqual([0, 0, 100, 100]);
        expect(s.scene.getTransform(a)[0]).toBeCloseTo(-1, 3);
    });
    it('is one shape to Boolean, Blend, Mask and Live Paint', () => {
        for (const run of ['boolean', 'blend', 'mask', 'live paint'] as const) {
            const s = setup();
            const { a, b, g } = group(s);
            s.select(g, a);
            if (run === 'boolean') s.input.booleanSelection('union');
            if (run === 'blend') s.input.blendSelection(2);
            if (run === 'mask') s.input.toggleMaskSelection();
            if (run === 'live paint') s.input.makeLivePaintGroup();
            expect(Array.from(s.scene.getNodeChildren(g)), run).toEqual([a, b]);
            if (run === 'mask') expect(s.scene.getNodeIsMask(g)).toBe(true);
            else expect(s.roots(), run).toEqual([g]);
        }
    });
    it('leaves only live shapes selected once both are ungrouped', () => {
        const s = setup();
        const { a, b, g } = group(s);
        const c = s.e.add_rect(400, 0, 50, 50);
        const outer = s.scene.groupNodes([g, c]);
        for (const order of [
            [outer, g],
            [g, outer],
        ]) {
            s.select(...order);
            s.input.ungroupSelection();
            expect(s.selection().sort()).toEqual([a, b, c].sort());
            s.scene.undo();
        }
    });
    it('is duplicated once', () => {
        const s = setup();
        const { a, g } = group(s);
        s.select(g, a);
        s.key('d', { metaKey: true });
        expect(s.roots().length).toBe(2);
        expect(s.scene.getNodeChildren(g).length).toBe(2);
    });
});

it('right-click inside an entered group keeps to the member', () => {
    const s = setup();
    const { a, b, g } = group(s);
    s.click(50, 50);
    s.input.onDoubleClick(s.ev(50, 50, { detail: 2 }));
    expect(s.selection()).toEqual([a]);
    s.input.onContextMenu(s.ev(50, 50));
    expect(s.selection()).toEqual([a]);
    s.input.onContextMenu(s.ev(250, 50));
    expect(s.selection()).toEqual([b]);
    s.key('Delete');
    expect(s.roots()).toEqual([g]);
});

it('the pick tolerance is a distance on the screen', () => {
    for (const [zoom, hit] of [
        [0.25, true],
        [4, false],
    ] as const) {
        const s = setup({ zoom });
        const a = s.e.add_path(
            polyline([
                [0, 0],
                [400, 0],
            ]),
        );
        expect(s.scene.hitTest(200, 10) === a).toBe(hit);
        s.click(200, 10);
        expect(s.selection()).toEqual(hit ? [a] : []);
        // ...and follows the view as it zooms.
        s.view.zoom = hit ? 4 : 0.25;
        expect(s.scene.hitTest(200, 10) === a).toBe(!hit);
    }
});

describe('drawing thresholds are screen distances', () => {
    const drawn = (tool: string, zoom: number, px: number) => {
        const s = setup({ tool, zoom });
        s.drag(3000, 3000, 3000 + px / zoom, 3000 + px / zoom);
        return s.roots().length;
    };
    it('a clear drag draws, however far in', () => {
        expect(drawn('rect', 10, 40)).toBe(1);
        expect(drawn('ellipse', 10, 40)).toBe(1);
        expect(drawn('line', 40, 50)).toBe(1);
    });
    it('a tremor does not, however far out', () => {
        expect(drawn('rect', 0.1, 1)).toBe(0);
        expect(drawn('line', 0.1, 1)).toBe(0);
    });
});

describe('⌘A', () => {
    it('inside an entered group selects its unlocked, visible members', () => {
        const s = setup();
        const ids = [0, 1, 2, 3].map((i) => s.e.add_rect(i * 100, 0, 50, 50));
        const g = s.scene.groupNodes(ids);
        s.e.add_rect(0, 500, 50, 50);
        s.e.set_node_locked(ids[2], true);
        s.e.set_node_visible(ids[3], false);
        s.select(g);
        s.input.enterSelectedNode(g);
        s.key('a', { metaKey: true });
        expect(s.selection()).toEqual([ids[0], ids[1]]);
        // Still inside: a click picks a member, and Delete spares the group.
        s.select(ids[1]);
        s.click(25, 25);
        expect(s.selection()).toEqual([ids[0]]);
        s.key('a', { metaKey: true });
        s.key('Delete');
        expect(Array.from(s.scene.getNodeChildren(g))).toEqual([ids[2], ids[3]]);
    });
    it('at the root selects the top level', () => {
        const s = setup();
        const { g } = group(s);
        const r = s.e.add_rect(0, 500, 50, 50);
        s.key('a', { metaKey: true });
        expect(s.selection()).toEqual([g, r]);
    });
});
