/// <reference types="node" />
/**
 * Edits made through the property panel: what they change on each selected
 * object, and that each is exactly one undo step.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeEditor, setupEditorTests } from '../test/test_editor';

beforeAll(setupEditorTests);

let scene: any;
let ui: any;
beforeEach(() => {
    ({ scene, ui } = makeEditor());
});

const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const field = (title: string) => document.querySelector(`[title^="${title}"] input`) as any;
const fire = (el: Element, type: string) => el.dispatchEvent(new Event(type, { bubbles: true }));
const type = (el: any, value: string) => {
    el.value = value;
    fire(el, 'input');
};
const enter = (el: any, value: string) => {
    type(el, value);
    fire(el, 'change');
};
const select = (...ids: number[]) => {
    ids.forEach((id, i) => {
        scene.selectNode(id, i > 0);
    });
    ui.syncWithSelection();
};
const rects = (n: number): number[] =>
    Array.from({ length: n }, (_, i) => scene.addRect(i * 120, i * 10, 100, 50));
const style = (id: number) => scene.getNodeStyle(id);
const restyle = (id: number, over: object) =>
    scene.setNodeStyleNoHistory(id, JSON.stringify({ ...style(id), ...over }));
const box = (id: number) => (Array.from(scene.getNodeBounds(id)) as number[]).map(Math.round);
const pointer = (el: Element, kind: string, clientX: number) => {
    const e: any = new MouseEvent(kind, { clientX, bubbles: true });
    e.pointerId = 1;
    el.dispatchEvent(e);
};
const scrub = (label: Element, dx: number) => {
    pointer(label, 'pointerdown', 0);
    pointer(label, 'pointermove', dx / 2);
    pointer(label, 'pointermove', dx);
    pointer(label, 'pointerup', dx);
};
const gradient = {
    gradient_type: 'Linear',
    stops: [
        { offset: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
        { offset: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
    ],
    start_x: 0,
    start_y: 0,
    end_x: 100,
    end_y: 0,
    spread: 0,
};

describe('names in the layer list', () => {
    it('shows markup as text', () => {
        const [id] = rects(1);
        const name = '<img src=x onerror=alert(1)> a & b';
        scene.setNodeName(id, name);
        ui.updateLayerList();
        expect(document.querySelector('#layer-list img')).toBeNull();
        expect(document.querySelector(`.layer-name[data-node-id="${id}"]`)!.textContent).toBe(name);
    });
});

describe('opacity and blend mode', () => {
    it('accepts 0', () => {
        const [id] = rects(1);
        select(id);
        enter($('opacity'), '0');
        expect(style(id).opacity).toBe(0);
    });

    it('ignores a blank field and shows the value again', () => {
        const [id] = rects(1);
        restyle(id, { opacity: 0.4 });
        select(id);
        enter($('opacity'), '');
        expect(style(id).opacity).toBeCloseTo(0.4);
        expect($('opacity').value).toBe('40');
    });

    it('writes only the one that was edited across a selection', () => {
        const [a, b] = rects(2);
        restyle(b, { opacity: 0.4, blend_mode: 3 });
        select(a, b);
        enter($('opacity'), '80');
        expect(style(b).blend_mode).toBe(3);
        restyle(b, { opacity: 0.4 });
        select(a, b);
        enter($('blend-mode'), '1');
        expect(style(b).opacity).toBeCloseTo(0.4);
        expect(style(b).blend_mode).toBe(1);
    });

    it('snapshots the next edit after one typed and taken back', () => {
        const [a, b] = rects(2);
        select(a);
        type($('opacity'), '50');
        type($('opacity'), '100');
        fire($('opacity'), 'blur');
        scene.setNodeName(b, 'renamed');
        select(b);
        enter($('opacity'), '30');
        scene.undo();
        expect(style(b).opacity).toBe(1);
        expect(scene.getNode(b).name).toBe('renamed');
    });
});

describe('stroke width', () => {
    it.each([
        ['one stroke', false],
        ['mixed strokes', true],
    ])('closes its gesture when typed and taken back (%s)', (_what, mixed) => {
        const ids = rects(2);
        if (mixed) {
            const [s] = style(ids[1]).strokes;
            restyle(ids[1], { strokes: [{ ...s, width: 7 }] });
            select(...ids);
        } else select(ids[0]);
        const w = field('Stroke thickness');
        type(w, '9');
        expect(scene.inGesture).toBe(true);
        fire(w, 'blur');
        expect(scene.inGesture).toBe(false);
    });
});

describe('gradient stops', () => {
    beforeEach(() => {
        const [id] = rects(1);
        restyle(id, { fills: [gradient] });
        select(id);
    });
    const fill = () => style(scene.getSelection()[0]).fills[0];

    it.each([
        ['Stop position', () => fill().stops[0].offset, 0],
        ['Stop opacity', () => fill().stops[0].color.a, 1],
        ['Gradient angle', () => fill().start_y, 0],
    ])('%s is one undo step however it is typed', (title, value, before) => {
        const input = field(title);
        for (const v of ['5', '50', '55']) type(input, v);
        expect(input.isConnected).toBe(true);
        fire(input, 'change');
        expect(value()).not.toBeCloseTo(before);
        scene.undo();
        expect(value()).toBeCloseTo(before);
    });

    it('survives scrubbing its label', () => {
        const label = document.querySelector('[title="Stop position %"] .dim-label')!;
        pointer(label, 'pointerdown', 0);
        pointer(label, 'pointermove', 10);
        expect(label.isConnected).toBe(true); // or the pointerup never reaches it
        pointer(label, 'pointermove', 20);
        pointer(label, 'pointerup', 20);
        expect(scene.inGesture).toBe(false);
        expect(fill().stops[0].offset).toBeCloseTo(0.2);
        scene.undo();
        expect(fill().stops[0].offset).toBe(0);
    });
});

describe('default swatches in the context bar', () => {
    it("recolors each object's own fill, undoably", () => {
        const [a, b] = rects(2);
        const green = { r: 0, g: 1, b: 0, a: 1 };
        const blue = { r: 0, g: 0, b: 1, a: 0.5 };
        restyle(b, { fills: [green, blue] });
        select(a, b);
        ui.updateActiveFillColor('#ff0000', true);
        ui.updateActiveFillColor('#ff0000');
        expect(style(b).fills).toEqual([{ r: 1, g: 0, b: 0, a: 1 }, blue]);
        scene.undo();
        expect(style(b).fills).toEqual([green, blue]);
    });
});

describe('a boolean group', () => {
    it('is painted itself, since its operands are never drawn', () => {
        const ids = rects(2);
        const group = scene.groupNodes(ids);
        scene.engine.set_boolean_op(group, 0);
        select(group);
        ui.updateActiveFillColor('#ff0000');
        expect(style(group).fills).toEqual([{ r: 1, g: 0, b: 0, a: 1 }]);
        expect(style(ids[0]).fills).not.toEqual(style(group).fills);
    });
});

describe('typography', () => {
    const text = (id: number) => scene.getNodeGeometry(id).Text;

    it('does not touch the size while the field is blank', () => {
        const id = scene.addText(0, 50, 'Hi', 20);
        select(id);
        type($('text-font-size'), '');
        expect(text(id).font_size).toBe(20);
        expect($('text-font-size').value).toBe('');
        type($('text-line-height'), '1.');
        expect($('text-line-height').value).not.toBe('1.2');
    });

    it('edits one property of every selected text in one step', () => {
        const a = scene.addText(0, 50, 'A', 20);
        const b = scene.addText(0, 90, 'B', 30);
        scene.engine.set_text_style(b, 700, true, 2);
        select(a, b);
        enter($('text-font-size'), '40');
        expect([text(a), text(b)]).toMatchObject([
            { content: 'A', font_size: 40 },
            { content: 'B', font_size: 40, font_weight: 700, italic: true, letter_spacing: 2 },
        ]);
        scene.undo();
        expect([text(a).font_size, text(b).font_size]).toEqual([20, 30]);
    });
});

describe('transform fields', () => {
    it.each([
        ['prop-x', '50', 0],
        ['prop-y', '70', 1],
    ])('%s moves every selected object there, in one step', (id, value, axis) => {
        const ids = rects(3);
        const before = ids.map(box);
        select(...ids);
        enter($(id), value);
        expect(ids.map((n) => box(n)[axis])).toEqual([+value, +value, +value]);
        scene.undo();
        expect(ids.map(box)).toEqual(before);
    });

    it('sizes and rotates every selected object', () => {
        const ids = rects(2);
        select(...ids);
        enter($('prop-w'), '30');
        expect(ids.map((n) => scene.getNodeGeometry(n).Rect)).toMatchObject([
            { width: 30, height: 50 },
            { width: 30, height: 50 },
        ]);
        enter($('prop-rotation'), '90');
        for (const n of ids) {
            expect(scene.getNodeTransformComponents(n).rotation_deg).toBeCloseTo(90);
        }
    });

    it('scrubbing moves a selection together instead of stacking it', () => {
        const ids = rects(2);
        select(...ids);
        scrub(document.querySelector('.dim-label[data-scrub="prop-x"]')!, 20);
        expect(ids.map((n) => box(n)[0])).toEqual([20, 140]);
    });

    it('moves a child selected with its group once', () => {
        const ids = rects(2);
        const group = scene.groupNodes(ids);
        select(group, ids[0]);
        enter($('prop-x'), '40');
        expect(ids.map((n) => box(n)[0])).toEqual([40, 160]);
    });

    it('shows and sets the length of a level line', () => {
        scene.renderer = {
            calculatePathBounds: ({ subpaths }: any) => {
                const pts = subpaths.flatMap((s: any) => s.points);
                const [xs, ys] = [pts.map((p: any) => p.x), pts.map((p: any) => p.y)];
                return {
                    minX: Math.min(...xs),
                    maxX: Math.max(...xs),
                    minY: Math.min(...ys),
                    maxY: Math.max(...ys),
                };
            },
            invalidateRenderCaches() {},
            invalidateNodeCaches() {},
            requestRender() {},
        };
        const pt = (x: number) => ({ x, y: 20, cp1: [x, 20], cp2: [x, 20] });
        const id = scene.addPath(JSON.stringify([{ points: [pt(0), pt(80)], closed: false }]));
        select(id);
        expect([$('prop-w').value, $('prop-h').value]).toEqual(['80', '0']);
        enter($('prop-w'), '200');
        expect(box(id)).toEqual([0, 20, 200, 20]);
        enter($('prop-h'), '50');
        expect(box(id)).toEqual([0, 20, 200, 20]);
    });

    it('ignores a blank field', () => {
        const [, id] = rects(2);
        select(id);
        enter($('prop-x'), '');
        expect(box(id)[0]).toBe(120);
    });

    it("sizes a rotated shape by its own sides, the ones it's showing", () => {
        const [id] = rects(1);
        scene.setNodeRotation(id, 90);
        select(id);
        expect([$('prop-w').value, $('prop-h').value]).toEqual(['100', '50']);
        enter($('prop-w'), '80');
        expect(scene.getNodeGeometry(id).Rect).toMatchObject({ width: 80, height: 50 });
    });
});

describe('artboard background', () => {
    it('is one undo step per color drag', () => {
        const [ab] = scene.getArtboards();
        scene.renderer = {
            selectedArtboardId: ab.id,
            requestRender() {},
            invalidateRenderCaches() {},
        };
        for (const c of ['#110000', '#220000', '#330000']) type($('ab-bg'), c);
        fire($('ab-bg'), 'change');
        expect(scene.inGesture).toBe(false);
        expect(scene.getArtboards()[0].background.r).toBeCloseTo(0.2);
        scene.undo();
        expect(scene.getArtboards()[0].background).toEqual(ab.background);
    });
});

describe('syncing', () => {
    it('reads each selected node once', () => {
        const ids = rects(4);
        ids.forEach((id, i) => {
            scene.selectNode(id, i > 0);
        });
        const read = vi.spyOn(scene, 'getNode');
        ui.syncWithSelection();
        const times = ids.map((id) => read.mock.calls.filter(([n]) => n === id).length);
        expect(times).toEqual([1, 1, 1, 1]);
    });
});
