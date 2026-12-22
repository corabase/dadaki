/** Calling a drag off (Escape, ⌘Z), commands pressed during one, and presses that
 *  never become one: none of them may leave state, or cost an undo or redo step. */
import { beforeAll, describe, expect, it } from 'vitest';
import { type HarnessOptions, loadEngine, polyline, setupInput } from '../test/input_test_harness';
import { GradientEditController } from './gradient_edit';
import { MeshEditController } from './mesh_edit';
import { makeRectMesh } from './mesh_geom';

const RED = { r: 1, g: 0, b: 0, a: 1 };
const GRADIENT = {
    gradient_type: 'Linear',
    stops: [
        { offset: 0, color: RED },
        { offset: 1, color: { r: 0, g: 1, b: 0, a: 1 } },
    ],
    start_x: 0,
    start_y: 50,
    end_x: 100,
    end_y: 50,
};

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
const setup = (o?: HarnessOptions) => setupInput(wasm, o);

describe('Escape calls off whatever is being dragged', () => {
    it('leaves no phantom frame behind after a rotated resize', () => {
        const s = setup();
        const a = s.e.add_rect(100, 100, 100, 100);
        s.scene.setNodeRotation(a, 30);
        s.click(150, 150);
        const h = s.handle('se');
        s.down(h.x, h.y);
        s.move(h.x + 60, h.y + 60);
        s.key('Escape');
        s.up(h.x + 60, h.y + 60);
        expect(s.input.getSelectionFrame()!.w).toBeCloseTo(100, 1);

        // The next shape's own handle has to be grabbable.
        const b = s.e.add_rect(500, 500, 40, 40);
        s.click(900, 900);
        s.click(520, 520);
        s.drag(540, 540, 600, 600, { metaKey: true });
        expect(s.bounds(b)).toEqual([500, 500, 600, 600]);
    });

    it('ends a corner-radius drag', () => {
        const s = setup();
        const a = s.scene.addRect(100, 100, 100, 100);
        s.click(150, 150);
        const at = [8, 10, 12, 14, 16, 18, 20].find((o) =>
            s.input.checkCornerRadiusHandle({ x: 100 + o, y: 100 + o }),
        )!;
        s.down(100 + at, 100 + at);
        s.move(130, 130);
        expect(s.scene.getNodeStyle(a)!.corner_radius).toBeGreaterThan(0);
        s.key('Escape');
        s.move(140, 140);
        s.up(140, 140);
        expect(s.scene.getNodeStyle(a)!.corner_radius).toBe(0);
        expect(s.selection()).toEqual([a]);
    });

    it('puts an anchor back and stays in node editing', () => {
        const s = setup({ tool: 'direct' });
        const a = s.e.add_path(
            polyline(
                [
                    [0, 0],
                    [100, 0],
                    [100, 100],
                    [0, 100],
                ],
                true,
            ),
        );
        s.click(50, 50);
        s.down(0, 0);
        s.move(-40, -40);
        s.key('Escape');
        s.move(-60, -60);
        s.up(-60, -60);
        expect(s.bounds(a)).toEqual([0, 0, 100, 100]);
        expect(s.input.editingNodeId).toBe(a);
        expect(s.anchors(a)[0]).toEqual([0, 0]);
        expect(s.input.editingPoints).toEqual(s.scene.getNodeGeometry(a)!.Path!.subpaths);
    });

    it('puts a ruler guide back', () => {
        const s = setup();
        s.withGuides();
        s.scene.addGuide('x', 300);
        s.down(300, 50);
        s.move(380, 50);
        s.key('Escape');
        s.move(400, 50);
        s.up(400, 50);
        expect(Array.from(s.scene.getGuides().x)).toEqual([300]);
    });

    it('puts an artboard and its contents back', () => {
        const s = setup();
        const id = s.scene.addArtboard(0, 0, 300, 300);
        const a = s.e.add_rect(50, 50, 50, 50);
        s.view.artboardLabelHitTest = (() => id) as never;
        s.down(5, -10);
        s.move(105, 90);
        expect(s.bounds(a)).toEqual([150, 150, 200, 200]);
        s.key('Escape');
        s.move(205, 90);
        s.up(205, 90);
        expect(s.bounds(a)).toEqual([50, 50, 100, 100]);
        expect(s.scene.getArtboards().find((b) => b.id === id)!.x).toBe(0);
    });

    it('forgets a pending Shift-deselect', () => {
        const s = setup();
        const a = s.e.add_rect(0, 0, 60, 60);
        s.e.add_rect(100, 0, 60, 60);
        s.click(30, 30);
        s.click(130, 30, { shiftKey: true });
        s.down(30, 30, { shiftKey: true });
        s.move(60, 90, { shiftKey: true });
        s.key('Escape');
        s.up(60, 90);
        s.select(a);
        s.click(30, 30);
        expect(s.selection()).toEqual([a]);
    });
});

describe('commands during a drag', () => {
    it('Delete mid-resize neither deletes nor resurrects the shape', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        s.click(25, 25);
        s.down(50, 50);
        s.move(70, 70);
        s.key('Delete');
        expect(s.roots()).toEqual([a]);
        s.move(90, 90, { metaKey: true });
        s.up(90, 90);
        expect(s.bounds(a)).toEqual([0, 0, 90, 90]);
    });

    it('⌘Z mid-move calls the move off instead of undoing underneath it', () => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 50, 50);
        s.click(25, 25);
        s.down(25, 25);
        s.move(60, 25);
        s.key('z', { metaKey: true });
        s.move(120, 25);
        s.up(120, 25);
        expect(s.bounds(a)).toEqual([0, 0, 50, 50]);
        s.key('z', { metaKey: true });
        expect(s.roots()).toEqual([]);
    });
});

describe('a press that never moves is not an edit', () => {
    const cases: [string, (s: ReturnType<typeof setup>) => void][] = [
        ['resize handle', (s) => s.click(200, 200)],
        ['rotate handle', (s) => s.click(210, 210)],
        [
            'corner-radius handle',
            (s) => {
                const at = [8, 10, 12, 14, 16, 18, 20].find((o) =>
                    s.input.checkCornerRadiusHandle({ x: 100 + o, y: 100 + o }),
                )!;
                s.click(100 + at, 100 + at);
            },
        ],
        [
            'ruler guide',
            (s) => {
                s.withGuides();
                s.click(400, 20);
            },
        ],
        [
            'artboard label',
            (s) => {
                const id = s.scene.getArtboards()[0].id;
                s.view.artboardLabelHitTest = (() => id) as never;
                s.click(5, -10);
            },
        ],
        ['align with nothing to align', (s) => s.key('a', { altKey: true })],
    ];
    for (const [name, press] of cases) {
        it(`${name}: no undo step, and redo survives`, () => {
            const s = setup();
            s.scene.addArtboard(-1000, -1000, 10, 10);
            s.scene.addGuide('x', 400);
            const a = s.scene.addRect(100, 100, 100, 100);
            const b = name.startsWith('align') ? s.scene.addRect(100, 300, 50, 50) : -1;
            s.primeRedo(a);
            s.select(...(b >= 0 ? [a, b] : [a]));
            const undo = s.undoLen();
            press(s);
            expect(s.redoLen()).toBe(1);
            expect(s.undoLen()).toBe(undo);
        });
    }

    it('dragging the same handles is still one undo step', () => {
        const s = setup();
        const a = s.scene.addRect(100, 100, 100, 100);
        s.select(a);
        const undo = s.undoLen();
        s.drag(200, 200, 260, 260, { metaKey: true });
        expect(s.undoLen()).toBe(undo + 1);
        s.scene.undo();
        expect(s.bounds(a)).toEqual([100, 100, 200, 200]);
    });
});

describe('gradient and mesh handle drags', () => {
    const filled = (fill: unknown) => {
        const s = setup();
        const a = s.scene.addRect(0, 0, 100, 100);
        s.scene.setNodeStyle(
            a,
            JSON.stringify({ ...s.scene.getNodeStyle(a)!, fills: [fill], strokes: [] }),
        );
        const fills = () => JSON.stringify(s.scene.getNodeStyle(a)!.fills);
        const later = () => {
            s.primeRedo(a);
            return { undo: s.undoLen(), fills: fills() };
        };
        return { s, a, fills, later };
    };

    it('a gradient handle: a press costs nothing, a cancelled drag leaves no redo', () => {
        const { s, a, fills, later } = filled(GRADIENT);
        const ge = new GradientEditController(s.scene);
        ge.activate(a, 0);
        const was = later();
        ge.beginDrag({ type: 'end' }, { x: 100, y: 50 });
        ge.moveDrag({ x: 100, y: 50 }, false);
        ge.endDrag();
        expect([s.undoLen(), s.redoLen()]).toEqual([was.undo, 1]);

        ge.beginDrag({ type: 'end' }, { x: 100, y: 50 });
        ge.moveDrag({ x: 60, y: 50 }, false);
        expect(fills()).not.toBe(was.fills);
        ge.cancelDrag();
        expect(fills()).toBe(was.fills);
        expect(s.redoLen()).toBe(0);
        expect(s.scene.inGesture).toBe(false);
    });

    it('a cancelled stop insert takes the stop back', () => {
        const { s, a, fills, later } = filled(GRADIENT);
        const ge = new GradientEditController(s.scene);
        ge.activate(a, 0);
        const was = later();
        ge.beginInsertDrag(0.5, { x: 50, y: 50 });
        ge.moveDrag({ x: 70, y: 50 }, false);
        ge.cancelDrag();
        expect(fills()).toBe(was.fills);
        expect(ge.stopIndex).toBe(0);
        expect(s.redoLen()).toBe(0);
    });

    it('a mesh vertex: the same', () => {
        const { s, a, fills, later } = filled(makeRectMesh(0, 0, 100, 100, [0.5], [0.5], RED));
        const me = new MeshEditController(s.scene);
        me.activate(a, 0);
        const was = later();
        me.beginVertexDrag(4, { x: 50, y: 50 }, false);
        me.endDrag(false);
        expect([s.undoLen(), s.redoLen()]).toEqual([was.undo, 1]);
        me.beginVertexDrag(4, { x: 50, y: 50 }, false);
        me.moveDrag({ x: 70, y: 60 }, false, false);
        expect(fills()).not.toBe(was.fills);
        me.cancelDrag();
        expect(fills()).toBe(was.fills);
        expect(s.redoLen()).toBe(0);
    });
});

describe('opening something that has nothing to edit keeps redo', () => {
    it('double-clicking an image, Direct-clicking text', () => {
        const s = setup();
        const r = s.scene.addRect(900, 900, 10, 10);
        const image = s.e.add_image(0, 0, 200, 200, 1);
        const text = s.e.add_text(300, 100, 'hello', 60);
        s.primeRedo(r);
        s.click(100, 100);
        s.input.onDoubleClick(s.ev(100, 100, { detail: 2 }));
        s.ui.setActiveTool('direct');
        const b = s.bounds(text);
        s.click((b[0] + b[2]) / 2, (b[1] + b[3]) / 2);
        expect(s.redoLen()).toBe(1);
        expect(s.scene.getNode(image)!.node_type).toBe('Image');
        expect(s.scene.getNode(text)!.node_type).toBe('Text');
    });

    it('picking a path up with the pen and leaving it, from either end', () => {
        for (const x of [0, 100]) {
            const s = setup({ tool: 'pen' });
            const a = s.e.add_path(
                polyline([
                    [0, 0],
                    [60, 40],
                    [100, 0],
                ]),
            );
            s.primeRedo(a);
            const before = JSON.stringify(s.scene.getNodeGeometry(a));
            const undo = s.undoLen();
            s.click(x, 0);
            expect(s.input.penSourceNodeId).toBe(a);
            s.key('Escape');
            expect(JSON.stringify(s.scene.getNodeGeometry(a))).toBe(before);
            expect([s.undoLen(), s.redoLen()]).toEqual([undo, 1]);
        }
    });
});
