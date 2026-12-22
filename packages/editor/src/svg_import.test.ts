/// <reference types="node" />
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { allNodes, makeEditor, setupEditorTests } from '../test/test_editor';

beforeAll(setupEditorTests);

const wrap = (inner: string, attrs = 'width="200" height="200" viewBox="0 0 200 200"') =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${inner}</svg>`;

async function importSvg(inner: string, attrs?: string) {
    const { scene, ui } = makeEditor();
    await ui.parseSVG(wrap(inner, attrs));
    const nodes = allNodes(scene);
    const bounds = (n: any) =>
        Array.from(scene.getNodeBounds(n.id) as Float32Array).map((v) => Math.round(v * 100) / 100);
    return { scene, ui, nodes, leaves: nodes.filter((n) => n.node_type !== 'Group'), bounds };
}
const texts = (nodes: any[]) => nodes.map((n) => n.geometry.Text.content);

describe('strokes follow the transform', () => {
    it('scales width and dashes of a path with the viewBox', async () => {
        const { leaves } = await importSvg(
            '<path d="M4 12h16" stroke="#000" stroke-width="2" stroke-dasharray="1 2"/>',
            'width="240" height="240" viewBox="0 0 24 24"',
        );
        expect(leaves[0].style.strokes[0].width).toBeCloseTo(20);
        expect(leaves[0].style.strokes[0].dash_array).toEqual([10, 20]);
    });

    it('keeps an uneven scale on the node, so the stroke stretches with it', async () => {
        const { scene, leaves, bounds } = await importSvg(
            '<g transform="scale(10 2)"><line x1="1" y1="5" x2="11" y2="5" stroke="#000" stroke-width="2"/></g>',
        );
        expect(leaves[0].style.strokes[0].width).toBe(2);
        const t = scene.getTransform(leaves[0].id);
        expect([t[0], t[4]]).toEqual([10, 2]);
        expect(bounds(leaves[0])[0]).toBeCloseTo(10, 0);
    });
});

describe('path data', () => {
    it('reads arc flags written without separators', async () => {
        const compact = await importSvg('<path d="M10 10a10 10 0 0110 10"/>');
        const spaced = await importSvg('<path d="M10 10a10 10 0 0 1 10 10"/>');
        expect(compact.leaves).toHaveLength(1);
        expect(compact.leaves[0].geometry).toEqual(spaced.leaves[0].geometry);
    });

    it('starts the next subpath where a closed one began', async () => {
        const { leaves } = await importSvg('<path d="M10 10h10v10zl5 5h20"/>');
        expect(leaves[0].geometry.Path.subpaths[1].points).toHaveLength(3);
    });
});

describe('CSS reaches every property', () => {
    it.each([
        ['style', '<rect style="clip-path:url(#c)" width="100" height="100"/>'],
        ['class', '<rect class="c" width="100" height="100"/>'],
    ])('clips through %s', async (_how, rect) => {
        const { nodes } = await importSvg(
            `<style>.c{clip-path:url(#c)}</style><clipPath id="c"><rect width="50" height="50"/></clipPath>${rect}`,
        );
        expect(nodes.filter((n) => n.is_mask)).toHaveLength(1);
    });

    it('drops a group hidden by a class', async () => {
        const { leaves } = await importSvg(
            '<style>.h{display:none}</style><g class="h"><rect width="50" height="50"/></g><rect width="20" height="20"/>',
        );
        expect(leaves).toHaveLength(1);
        expect(leaves[0].geometry.Rect.width).toBe(20);
    });

    it('resolves currentColor, inherited stroke-opacity and every named color', async () => {
        const { leaves } = await importSvg(
            '<g color="#ff0000" fill="currentColor" stroke="#00f" stroke-opacity="0.3"><rect width="5" height="5"/></g>' +
                '<rect width="5" height="5" fill="mediumseagreen"/>',
        );
        expect(leaves[0].style.fills[0]).toMatchObject({ r: 1, g: 0, b: 0 });
        expect(leaves[0].style.strokes[0].paint.a).toBeCloseTo(0.3);
        expect(leaves[1].style.fills[0].g).toBeCloseTo(179 / 255);
    });
});

describe('opacity', () => {
    it('puts a group opacity on the group, not on its children', async () => {
        const { nodes, leaves } = await importSvg(
            '<g id="fade" opacity="0.5"><rect width="50" height="50"/><rect width="50" height="50" opacity="1"/></g>',
        );
        expect(nodes.find((n) => n.name === 'fade').style.opacity).toBe(0.5);
        expect(leaves.map((n) => n.style.opacity)).toEqual([1, 1]);
    });

    it('multiplies nested opacities that collapse onto one shape', async () => {
        const { leaves } = await importSvg(
            '<g opacity="0.5"><g opacity="0.5"><rect width="50" height="50" opacity="0.8"/></g></g>',
        );
        expect(leaves[0].style.opacity).toBeCloseTo(0.2);
    });

    it('applies the opacity of a <use>', async () => {
        const { leaves } = await importSvg(
            '<defs><rect id="r" width="5" height="5"/></defs><use href="#r" opacity="0.5"/>',
        );
        expect(leaves[0].style.opacity).toBe(0.5);
    });
});

describe('text', () => {
    it('keeps the text around a tspan, in order', async () => {
        const { scene, leaves } = await importSvg(
            '<text x="10" y="50" font-size="16">Hello <tspan font-weight="bold">big</tspan> world</text>',
        );
        expect(texts(leaves)).toEqual(['Hello ', 'big', ' world']);
        expect(leaves[1].geometry.Text.font_weight).toBe(700);
        const xs = leaves.map((n) => scene.getTransform(n.id)[2]);
        expect(xs).toEqual([10, 10 + 6 * 8, 10 + 9 * 8]);
    });

    it('turns stacked lines back into one multi-line text', async () => {
        const { leaves } = await importSvg(
            '<text x="10" y="50" font-size="10"><tspan x="10" dy="0">one</tspan><tspan x="10" dy="15"></tspan><tspan x="10" dy="15">three</tspan></text>',
        );
        expect(texts(leaves)).toEqual(['one\n\nthree']);
        expect(leaves[0].geometry.Text.line_height).toBeCloseTo(1.5);
    });

    it('offsets by dx and dy', async () => {
        const { scene, leaves } = await importSvg(
            '<text x="10" y="50" dx="5" dy="-3" font-size="10">a</text>',
        );
        const t = scene.getTransform(leaves[0].id);
        expect([t[2], t[5]]).toEqual([15, 47]);
    });

    it('reads text-anchor, inherited too', async () => {
        const { leaves } = await importSvg(
            '<g text-anchor="end"><text x="9" y="9" text-anchor="middle">a</text><text x="9" y="9">b</text></g>',
        );
        expect(leaves.map((n) => n.geometry.Text.text_align)).toEqual([1, 2]);
    });

    it('does not apply an em size again to each descendant', async () => {
        const { leaves } = await importSvg(
            '<g font-size="20"><text font-size="2em"><tspan>a</tspan></text></g>',
        );
        expect(leaves[0].geometry.Text.font_size).toBe(40);
    });

    it('imports nothing for an empty text', async () => {
        const { nodes } = await importSvg('<text x="10" y="50"> </text>');
        expect(nodes).toHaveLength(0);
    });
});

describe('line height', () => {
    it.each([
        ['1.5', 1.5],
        ['125%', 1.25],
        ['30px', 1.5],
        ['2em', 2],
        ['normal', 1.2],
    ])('reads %s', async (value, expected) => {
        const { leaves } = await importSvg(
            `<text y="50" style="font-size:20px;line-height:${value}">Hi</text>`,
        );
        expect(leaves[0].geometry.Text.line_height).toBeCloseTo(expected);
    });
});

describe('sizes', () => {
    it.each([
        ['width="100%" height="100%"', [0, 0, 800, 600]],
        ['width="1600"', [0, 0, 1600, 1200]],
    ])('fits the viewBox into a root of %s', async (size, expected) => {
        const { leaves, bounds } = await importSvg(
            '<rect width="800" height="600"/>',
            `${size} viewBox="0 0 800 600"`,
        );
        expect(bounds(leaves[0])).toEqual(expected);
    });

    it('converts a root size in millimetres', async () => {
        const { leaves, bounds } = await importSvg(
            '<rect width="210" height="297"/>',
            'width="210mm" height="297mm" viewBox="0 0 210 297"',
        );
        expect(bounds(leaves[0])[2]).toBeCloseTo(793.7, 0);
    });

    it('resolves percentages against the viewBox and skips shapes with no size', async () => {
        const { leaves } = await importSvg(
            '<rect width="100%" height="50%"/><rect height="10"/><circle cx="5" cy="5"/>',
            'width="800" height="600" viewBox="0 0 400 300"',
        );
        expect(leaves).toHaveLength(1);
        expect(leaves[0].geometry.Rect).toMatchObject({ width: 400, height: 150 });
    });
});

describe('gradients', () => {
    it('reads named, rgba, classed and percentage stops', async () => {
        const { leaves } = await importSvg(
            '<style>.b{stop-color:#00f}</style><linearGradient id="g"><stop offset="0%" stop-color="teal"/><stop offset="50%" stop-color="rgba(255,0,0,.5)"/><stop class="b" offset="100%"/></linearGradient><rect width="200" height="50" fill="url(#g)"/>',
        );
        const { stops } = leaves[0].style.fills[0];
        expect(stops.map((s: any) => s.offset)).toEqual([0, 0.5, 1]);
        expect(stops[0].color.g).toBeCloseTo(0.502, 2);
        expect(stops[1].color).toMatchObject({ r: 1, a: 0.5 });
        expect(stops[2].color).toMatchObject({ r: 0, g: 0, b: 1 });
    });

    it('takes userSpaceOnUse percentages of the viewport', async () => {
        const { leaves } = await importSvg(
            '<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="25%" x2="100%"><stop offset="0"/><stop offset="1" stop-color="red"/></linearGradient><rect width="200" height="50" fill="url(#g)"/>',
        );
        expect(leaves[0].style.fills[0]).toMatchObject({ start_x: 50, end_x: 200 });
    });
});

describe('structure', () => {
    it('imports what a link contains', async () => {
        const { leaves } = await importSvg('<a href="#x"><rect width="50" height="50"/></a>');
        expect(leaves).toHaveLength(1);
    });

    it('keeps the name of a shape alone in an unnamed group', async () => {
        const { leaves } = await importSvg('<g><rect id="logo" width="50" height="50"/></g>');
        expect(leaves[0].name).toBe('logo');
    });

    it('survives an image with corrupt data', async () => {
        const { leaves } = await importSvg(
            '<rect width="50" height="50"/><image width="10" height="10" href="data:image/png;base64,@@@"/>',
        );
        expect(leaves).toHaveLength(1);
    });

    it('rejects text that is not an SVG', async () => {
        const { ui } = makeEditor();
        await expect(ui.parseSVG('<svg xmlns="http://www.w3.org/2000/svg"><rect')).rejects.toThrow(
            'not a valid SVG',
        );
    });

    it('refuses to land in a document opened while it was decoding', async () => {
        const { scene, ui } = makeEditor();
        const pending = ui.parseSVG(wrap('<rect width="5" height="5"/>'));
        const other = makeEditor().scene.engine;
        scene.engine = other;
        await expect(pending).rejects.toThrow('Another document');
        expect(allNodes(scene)).toHaveLength(0);
    });
});

describe('filters that need rasterizing', () => {
    it('measures the element itself when it has no id', async () => {
        const { ui } = makeEditor();
        const measured: string[] = [];
        const proto = SVGElement.prototype as any;
        proto.getBBox = function (this: Element) {
            measured.push(this.getAttribute('width')!);
            return { x: 0, y: 0, width: 0, height: 0 };
        };
        await ui.parseSVG(
            wrap(
                '<filter id="f" x="0"><feGaussianBlur stdDeviation="2"/></filter><rect width="5" height="5"/><rect width="7" height="5" filter="url(#f)"/>',
            ),
        );
        delete proto.getBBox;
        expect(measured).toEqual(['7']);
    });
});

describe('active content', () => {
    it('never attaches event handlers, scripts or page-wide styles', async () => {
        const { ui } = makeEditor();
        const attached: Element[] = [];
        const append = vi.spyOn(document.body, 'appendChild').mockImplementation(function (
            this: Node,
            node: any,
        ) {
            attached.push(node);
            return Node.prototype.appendChild.call(this, node);
        } as any);
        await ui.parseSVG(
            wrap(
                '<style>body{display:none}</style><script>1</script><filter id="f" x="0"><feGaussianBlur stdDeviation="2"/></filter><g filter="url(#f)" onload="x()"><foreignObject><img onerror="x()"/></foreignObject><rect width="5" height="5"/></g>',
            ),
        );
        append.mockRestore();
        const host = attached.find((n) => (n as HTMLElement).shadowRoot) as HTMLElement;
        expect(host).toBeTruthy();
        const html = host.shadowRoot!.innerHTML;
        expect(html).toContain('<rect');
        expect(html).not.toMatch(/onload|onerror|<script|foreignObject/i);
        expect(host.querySelector('style')).toBeNull();
    });
});

describe('round trip', () => {
    async function roundTrip(build: (scene: any) => number) {
        const a = makeEditor();
        const id = build(a.scene);
        const svg: string = a.ui.buildSVGString();
        const before = allNodes(a.scene).find((n) => n.id === id);
        const b = makeEditor();
        await b.ui.parseSVG(svg);
        return { svg, before, after: allNodes(b.scene), scene: b.scene };
    }
    const red = { r: 1, g: 0, b: 0, a: 1 };
    const blue = { r: 0, g: 0, b: 1, a: 0.5 };
    const stroke = (paint: any, width: number, alignment: string) => ({
        paint,
        width,
        cap: 0,
        join: 0,
        dash_array: [],
        dash_offset: 0,
        miter_limit: 4,
        alignment,
    });

    it('keeps every fill, stroke and alignment', async () => {
        const { svg, before, after } = await roundTrip((scene) => {
            const id = scene.addRect(0, 0, 80, 40);
            const style = scene.getNodeStyle(id);
            style.fills = [red, blue];
            style.strokes = [stroke(red, 6, 'Inner'), stroke(blue, 3, 'Outer')];
            style.opacity = 0.5;
            scene.setNodeStyle(id, JSON.stringify(style));
            return id;
        });
        expect(svg).toContain('stroke-width="12"');
        expect(svg).toContain('clip-path="url(#strokeside');
        expect(svg).toContain('mask="url(#strokeside');
        expect(after).toHaveLength(1);
        expect(after[0].style.fills).toEqual(before.style.fills);
        expect(after[0].style.strokes).toEqual(before.style.strokes);
        expect(after[0].style.opacity).toBe(0.5);
    });

    it('keeps an elliptical radial gradient', async () => {
        const gradient = {
            gradient_type: 'Radial',
            stops: [
                { offset: 0, color: red },
                { offset: 1, color: blue },
            ],
            start_x: 0.5,
            start_y: 0.5,
            end_x: 1,
            end_y: 0.5,
            spread: 0,
            transform: [80, 0, 0, 40, 0, 0],
        };
        const { after } = await roundTrip((scene) => {
            const id = scene.addRect(0, 0, 80, 40);
            const style = scene.getNodeStyle(id);
            style.fills = [gradient];
            scene.setNodeStyle(id, JSON.stringify(style));
            return id;
        });
        expect(after[0].style.fills[0].transform).toEqual(gradient.transform);
        expect(after[0].style.fills[0].end_x).toBe(1);
    });

    it('keeps multi-line, centered text as one text', async () => {
        const { before, after } = await roundTrip((scene) => {
            const id = scene.addText(30, 30, 'one\n\nthree', 20);
            scene.engine.set_text_properties(id, 'Inter', 1, 1.5);
            return id;
        });
        expect(after).toHaveLength(1);
        for (const key of ['content', 'text_align', 'line_height', 'font_size', 'font_family']) {
            expect(after[0].geometry.Text[key]).toEqual(before.geometry.Text[key]);
        }
    });

    it('exports a rotated selection with its rotation, not the inverse', () => {
        const { scene, ui } = makeEditor();
        const id = scene.addRect(0, 0, 80, 40);
        const [c, s] = [Math.cos(0.5), Math.sin(0.5)];
        scene.setNodeTransform(id, [c, s, 0, -s, c, 0, 0, 0, 1]);
        const m = ui
            .buildSVGStringForSelection([id])
            .match(/matrix\(([^)]+)\)/)![1]
            .split(',');
        expect(Number(m[1])).toBeCloseTo(s);
        expect(Number(m[2])).toBeCloseTo(-s);
    });
});
