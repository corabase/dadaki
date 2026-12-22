/**
 * blend.ts — Illustrator-style Blend.
 *
 * Generates `steps` in-between shapes between two selected objects: the outer
 * contour is morphed and the fill color interpolated across the steps, and
 * everything (the two originals + the in-betweens) is grouped.
 *
 * Deliberately minimal — the whole feature reduces to a single "steps" field.
 * This is a static blend: it emits real, editable path nodes once (not a live
 * re-computing object). Both contours are sampled to a common point count in
 * world space so correspondence is stable regardless of each shape's transform.
 */
import type { CanvasKit } from 'canvaskit-wasm';
import { nodeToWorldPath } from './boolean_ops';
import { type Color, isGradient, type PathPoint, type Subpath } from './types';
import type { WasmScene } from './wasm_scene';

const SAMPLES = 64;

type Pt = [number, number];

interface Contour {
    pts: Pt[];
    closed: boolean;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** World-space outer contour of a node (works for any shape — rect/ellipse/path/
 *  group), sampled to `n` points by arc length via CanvasKit's ContourMeasure. */
function worldContour(ck: CanvasKit, scene: WasmScene, id: number, n: number): Contour | null {
    const path = nodeToWorldPath(ck, scene, id);
    if (!path) return null;
    // The longest contour: in a shape with a hole, the hole may come first.
    const iter = new ck.ContourMeasureIter(path, false, 1);
    let measure = iter.next();
    for (let next = measure && iter.next(); measure && next; next = iter.next()) {
        const longer = next.length() > measure.length();
        (longer ? measure : next).delete();
        if (longer) measure = next;
    }
    if (!measure) {
        iter.delete();
        path.delete();
        return null;
    }
    const len = measure.length();
    const closed = measure.isClosed();
    const pts: Pt[] = [];
    for (let k = 0; k < n; k++) {
        const denom = closed ? n : n - 1; // closed: don't duplicate the start point
        const posTan = measure.getPosTan((k / denom) * len);
        pts.push([posTan[0], posTan[1]]);
    }
    measure.delete();
    iter.delete();
    path.delete();
    return { pts, closed };
}

const centered = (pts: Pt[]): Pt[] => {
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    return pts.map(([x, y]) => [x - cx, y - cy]);
};

const signedArea = (pts: Pt[]) =>
    pts.reduce((sum, p, i) => {
        const q = pts[(i + 1) % pts.length];
        return sum + p[0] * q[1] - q[0] * p[1];
    }, 0);

/**
 * `moving`'s points, reordered to run the same way round as `fixed`'s and to
 * start at the matching place. Which point an outline starts from, and which way
 * it runs, depend on how it was drawn: pairing points by index alone turned the
 * shapes in between inside out, down to nothing halfway to a mirror image.
 */
function alignContour(fixed: Contour, moving: Contour): Pt[] {
    const n = moving.pts.length;
    const ref = centered(fixed.pts);
    const fit = (pts: Pt[], shift: number) =>
        ref.reduce((s, p, k) => {
            const q = pts[(k + shift) % n];
            return s + p[0] * q[0] + p[1] * q[1];
        }, 0);

    let directions = [moving.pts, [...moving.pts].reverse()];
    if (fixed.closed && moving.closed) {
        const opposed = signedArea(fixed.pts) * signedArea(moving.pts) < 0;
        directions = [directions[opposed ? 1 : 0]];
    }
    let best = { pts: moving.pts, shift: 0, score: -Infinity };
    for (const pts of directions) {
        const local = centered(pts);
        // An open line has to start at one of its ends.
        for (let shift = 0; shift < (moving.closed ? n : 1); shift++) {
            const score = fit(local, shift);
            if (score > best.score) best = { pts, shift, score };
        }
    }
    return best.pts.map((_, k) => best.pts[(k + best.shift) % n]);
}

const boxOf = (pts: Pt[]) => {
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
    const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
    return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 };
};

/** The node's first solid fill color, or null (gradients/patterns aren't lerped). */
function solidFill(scene: WasmScene, id: number): Color | null {
    const f = scene.getNodeStyle(id)?.fills?.[0] as
        | (Color & { gradient_type?: unknown; image_id?: unknown })
        | undefined;
    if (!f || typeof f.r !== 'number') return null;
    if ('gradient_type' in f || 'image_id' in f) return null;
    return f;
}

/**
 * Create `steps` in-between shapes between nodes A and B, grouped with them.
 * Returns the blend group id, or null if either shape has no usable contour.
 */
/** Compute the in-between blend outlines in WORLD space, without mutating the
 *  scene. Pure — also backs the live preview. Null if either shape can't sample. */
export function computeBlendSubpaths(
    ck: CanvasKit,
    scene: WasmScene,
    idA: number,
    idB: number,
    steps: number,
): Subpath[] | null {
    if (steps < 1 || !Number.isFinite(steps)) return null;
    const cA = worldContour(ck, scene, idA, SAMPLES);
    const cB = worldContour(ck, scene, idB, SAMPLES);
    if (!cA || !cB) return null;
    const closed = cA.closed && cB.closed;
    // Turn whichever outline is closed: an open one has a fixed start.
    let a = cA.pts;
    let b = cB.pts;
    if (cA.closed && !cB.closed) a = alignContour(cB, cA);
    else b = alignContour(cA, cB);

    const out: Subpath[] = [];
    for (let i = 1; i <= steps; i++) {
        const t = i / (steps + 1);
        const points: PathPoint[] = [];
        for (let k = 0; k < SAMPLES; k++) {
            const x = lerp(a[k][0], b[k][0], t);
            const y = lerp(a[k][1], b[k][1], t);
            points.push({ x, y, cp1: [x, y], cp2: [x, y] });
        }
        out.push({ points, closed });
    }
    return out;
}

/** Stretch a copy's linear and radial fills about its middle, from the size of
 *  the shape they were copied from to its own. */
function resizeGradients(
    scene: WasmScene,
    id: number,
    from: ReturnType<typeof boxOf>,
    to: { w: number; h: number },
) {
    const style = scene.getNodeStyle(id);
    if (!style?.fills || from.w < 1e-6 || from.h < 1e-6) return;
    const kx = to.w / from.w;
    const ky = to.h / from.h;
    const x = (v: number) => from.cx + (v - from.cx) * kx;
    const y = (v: number) => from.cy + (v - from.cy) * ky;
    const fills = style.fills.map((f) =>
        isGradient(f) && !f.transform
            ? {
                  ...f,
                  start_x: x(f.start_x),
                  start_y: y(f.start_y),
                  end_x: x(f.end_x),
                  end_y: y(f.end_y),
              }
            : f,
    );
    scene.setNodeStyleNoHistory(id, JSON.stringify({ ...style, fills }));
}

export function blendNodes(
    ck: CanvasKit,
    scene: WasmScene,
    first: number,
    second: number,
    steps: number,
): number | null {
    // Back to front, so that clicking the front one first doesn't put it behind.
    const [idA, idB] = scene.sortByPaintOrder([first, second]);
    const subs = computeBlendSubpaths(ck, scene, idA, idB, steps);
    if (!subs) return null;
    const fillA = solidFill(scene, idA);
    const fillB = solidFill(scene, idB);

    // The copies keep A's own scale and turn, which its stroke width and any
    // gradient are measured in, and sit where their outline is.
    const m = scene.getTransform(idA); // world, row-major
    const det = m[0] * m[4] - m[1] * m[3];
    const flat = Math.abs(det) < 1e-9;
    const [ma, mb, mc, md] = flat ? [1, 0, 0, 1] : [m[0], m[1], m[3], m[4]];
    const toLocal = (x: number, y: number): Pt => {
        const k = flat ? 1 : det;
        return [(md * x - mb * y) / k, (ma * y - mc * x) / k];
    };
    const outlineA = worldContour(ck, scene, idA, SAMPLES);
    if (!outlineA) return null;
    const boxA = boxOf(outlineA.pts.map(([x, y]) => toLocal(x - m[2], y - m[5])));
    const parent = scene.getNodeParent(idA);
    const together = parent >= 0 && parent === scene.getNodeParent(idB);

    let groupId = -1;
    scene.transaction(() => {
        const newIds: number[] = [];
        subs.forEach((sp, idx) => {
            const t = (idx + 1) / (steps + 1);
            // Put this outline's middle where A has its own, so a gradient that
            // was centered on A is centered here.
            const local = sp.points.map((p) => toLocal(p.x, p.y));
            const box = boxOf(local);
            const [dx, dy] = [boxA.cx - box.cx, boxA.cy - box.cy];
            const points = local.map(([lx, ly]) => {
                const at: Pt = [lx + dx, ly + dy];
                return { x: at[0], y: at[1], cp1: at, cp2: at };
            });
            const id = scene.duplicateNode(idA);
            scene.replaceGeometryWithPath(id, [{ ...sp, points }]);
            let [tx, ty] = [-(ma * dx + mb * dy), -(mc * dx + md * dy)];
            let linear = [ma, mb, mc, md];
            if (together) {
                // Both shapes are in this group, so the blend belongs there too.
                scene.fileCopyBesideOriginal(id, idA);
                const p = scene.getTransform(parent);
                const pd = p[0] * p[4] - p[1] * p[3];
                if (Math.abs(pd) > 1e-9) {
                    const inv = (x: number, y: number): Pt => [
                        (p[4] * x - p[1] * y) / pd,
                        (p[0] * y - p[3] * x) / pd,
                    ];
                    const [u, v] = [inv(ma, mc), inv(mb, md)];
                    linear = [u[0], v[0], u[1], v[1]];
                    [tx, ty] = inv(tx - p[2], ty - p[5]);
                }
            }
            scene.setNodeTransform(id, [
                linear[0],
                linear[2],
                0,
                linear[1],
                linear[3],
                0,
                tx,
                ty,
                1,
            ]);
            if (fillA && fillB) {
                const style = scene.getNodeStyle(id);
                const fill = {
                    r: lerp(fillA.r, fillB.r, t),
                    g: lerp(fillA.g, fillB.g, t),
                    b: lerp(fillA.b, fillB.b, t),
                    a: lerp(fillA.a ?? 1, fillB.a ?? 1, t),
                };
                scene.setNodeStyleNoHistory(id, JSON.stringify({ ...style, fills: [fill] }));
            } else {
                resizeGradients(scene, id, boxA, box);
            }
            newIds.push(id);
        });
        groupId = scene.groupNodes([idA, ...newIds, idB]);
    });
    return groupId >= 0 ? groupId : null;
}
