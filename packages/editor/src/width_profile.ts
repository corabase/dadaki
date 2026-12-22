/**
 * width_profile.ts — Illustrator-style stroke width profiles.
 *
 * Applies a variable-width profile along an open path's centerline and outlines
 * it into a filled shape (a one-shot expand, like "Outline Stroke" but tapered).
 * Produces calligraphic / brush-like forms from a plain stroked path. Reuses
 * CanvasKit's ContourMeasure to sample position + tangent by arc length, offsets
 * each side by half the (profile-scaled) width, and emits a closed ribbon.
 *
 * Edits in place, one undo step. Works in the node's local space so its
 * transform is preserved.
 */
import type { CanvasKit } from 'canvaskit-wasm';
import { appendSubpathsToPath } from './boolean_ops';
import { strokeToSubpaths } from './outline_stroke';
import type { Paint, Subpath } from './types';
import type { WasmScene } from './wasm_scene';

export type WidthProfile = 'uniform' | 'taper-end' | 'taper-both' | 'bulge';

/** Width multiplier in [0,1] as a function of arc-length fraction t ∈ [0,1]. */
const PROFILES: Record<WidthProfile, (t: number) => number> = {
    uniform: () => 1,
    'taper-end': (t) => 1 - t, // thick start → point at the end
    'taper-both': (t) => Math.sin(Math.PI * t), // point at both ends, thick middle (leaf)
    bulge: (t) => 0.35 + 0.65 * Math.sin(Math.PI * t), // thick middle, thin (not zero) ends
};

const SAMPLES = 96;

/** For a path that has no stroke of its own. */
const DEFAULT_WIDTH = 16;

/**
 * Apply `profile` to the given path node, replacing its geometry with a filled
 * variable-width outline. Returns true on success. Only meaningful for a path
 * with an open subpath (that's what a width profile shapes); closed ones beside
 * it keep an even width.
 */
export function applyWidthProfile(
    ck: CanvasKit,
    scene: WasmScene,
    nodeId: number,
    profile: WidthProfile,
): boolean {
    const raw = scene.getNodeGeometry(nodeId)?.Path?.subpaths;
    if (!raw?.some((s) => !s.closed && s.points.length >= 2)) return false;
    // The outline on screen, with its rounded corners.
    const resolved = scene.getResolvedSubpaths(nodeId);
    const subpaths = resolved.length === raw.length ? resolved : raw;

    const style = scene.getNodeStyle(nodeId);
    const stroke = style?.strokes?.[0];
    const baseWidth = stroke?.width && stroke.width > 0 ? stroke.width : DEFAULT_WIDTH;
    const paint: Paint = stroke?.paint ?? style?.fills?.[0] ?? { r: 0, g: 0, b: 0, a: 1 };

    const outlines = subpaths.flatMap((sp) => {
        if (sp.points.length < 2) return [];
        if (!sp.closed) return ribbon(ck, sp, baseWidth, PROFILES[profile]) ?? [];
        // A closed shape beside the line keeps its own stroke, or its fill.
        if (!stroke || !(stroke.width > 0)) return sp;
        const path = new ck.Path();
        appendSubpathsToPath(path, [sp]);
        const edge = strokeToSubpaths(ck, path, stroke);
        path.delete();
        return edge ?? [];
    });
    if (outlines.length === 0) return false;

    scene.transaction(() => {
        scene.replaceGeometryWithPath(nodeId, outlines);
        scene.setNodeStyleNoHistory(
            nodeId,
            JSON.stringify({ ...style, fills: [paint], strokes: [] }),
        );
    });
    return true;
}

/** The filled outline of one open line's stroke, `width` wide times `profile`
 *  along its length. */
function ribbon(
    ck: CanvasKit,
    subpath: Subpath,
    width: number,
    profile: (t: number) => number,
): Subpath | null {
    const path = new ck.Path();
    appendSubpathsToPath(path, [subpath]);
    const iter = new ck.ContourMeasureIter(path, false, 1);
    const measure = iter.next();
    const left: [number, number][] = [];
    const right: [number, number][] = [];
    if (measure) {
        const len = measure.length();
        for (let k = 0; k <= SAMPLES; k++) {
            const t = k / SAMPLES;
            const [px, py, tx, ty] = measure.getPosTan(t * len); // tangent is unit length
            const w = (width * Math.max(0, profile(t))) / 2;
            const nx = -ty;
            const ny = tx; // unit normal
            left.push([px + nx * w, py + ny * w]);
            right.push([px - nx * w, py - ny * w]);
        }
        measure.delete();
    }
    iter.delete();
    path.delete();
    if (left.length === 0) return null;

    // Down the left side, back up the right side.
    const ring = left.concat(right.reverse());
    return { points: ring.map(([x, y]) => ({ x, y, cp1: [x, y], cp2: [x, y] })), closed: true };
}
