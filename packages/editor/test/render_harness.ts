/// <reference types="node" />
/**
 * Runs the real Renderer, on the real wasm engine and the real CanvasKit, without
 * a GPU: the WebGL surfaces are swapped for CPU ones, so a test can read back the
 * pixels a frame painted. It also counts the CanvasKit handles the renderer makes
 * and frees, to catch leaks and needless rebuilds.
 *
 * For test files under `@vitest-environment node`. Lives outside `src` because
 * that directory is published.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import CanvasKitInit, { type CanvasKit } from 'canvaskit-wasm';
import init, { Engine, History } from '../engine/pkg/engine';
import { registerEmbeddedFaces } from '../src/fonts';
import { Renderer } from '../src/renderer';
import { WasmScene } from '../src/wasm_scene';

// ─── Browser globals ───

let timers: { id: number; run: () => void }[] = [];
let nextTimer = 1;
const windowListeners = new Map<string, Set<(e: unknown) => void>>();

const fakeWindow = {
    devicePixelRatio: 1,
    addEventListener(type: string, cb: (e: unknown) => void) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (e: unknown) => void) {
        windowListeners.get(type)?.delete(cb);
    },
    setTimeout(run: () => void) {
        const id = nextTimer++;
        timers.push({ id, run });
        return id;
    },
    clearTimeout(id: number) {
        timers = timers.filter((t) => t.id !== id);
    },
};
Object.assign(globalThis, {
    window: fakeWindow,
    document: {
        getElementById: () => ({}), // "the stylesheet link is already there"
    },
});

/** Run the renderer's pending timers now, whatever their delay. */
export function flushTimers(max = 20) {
    for (let n = 0; timers.length > 0 && n < max; n++) timers.shift()!.run();
}
export const pendingTimers = () => timers.length;
export const windowListenerCount = (type: string) => windowListeners.get(type)?.size ?? 0;

// ─── CanvasKit ───

type AnyFn = (...args: unknown[]) => unknown;
/** Every live handle the renderer made, with the call that made it. */
const live = new Map<object, string>();
const madeCount = new Map<string, number>();

function track<T>(o: T, label: string): T {
    const h = o as { delete?: unknown; isDeleted?: unknown } | null;
    if (h && typeof h.delete === 'function' && typeof h.isDeleted === 'function') {
        madeCount.set(label, (madeCount.get(label) ?? 0) + 1);
        live.set(h, label);
    }
    return o;
}

/** How often the renderer has called e.g. `new Path` or `Shader.MakeLinearGradient`. */
export const made = (label: string) => madeCount.get(label) ?? 0;

/** Undeleted handles by the call that made them. */
export function liveHandles(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const label of live.values()) out[label] = (out[label] ?? 0) + 1;
    return out;
}

/** What `after` holds beyond `before`; empty when nothing leaked. */
export function leaked(before: Record<string, number>, after = liveHandles()) {
    const out: Record<string, number> = {};
    for (const [label, n] of Object.entries(after)) {
        const d = n - (before[label] ?? 0);
        if (d > 0) out[label] = d;
    }
    return out;
}

function trackDeletes(raw: CanvasKit) {
    const probe = new raw.Paint();
    let proto = Object.getPrototypeOf(probe);
    while (!Object.hasOwn(proto, 'delete')) proto = Object.getPrototypeOf(proto);
    const del = proto.delete as AnyFn;
    proto.delete = function (this: object) {
        live.delete(this);
        return del.call(this);
    };
    probe.delete();
}

/** CanvasKit with counting constructors and factories, and no WebGL. */
function instrument(raw: CanvasKit): CanvasKit {
    const surface = (label: string) => (_gr: unknown, w: number, h: number) =>
        track(raw.MakeSurface(w, h), label);
    const overrides: Record<string, unknown> = {
        GetWebGLContext: () => 1,
        MakeGrContext: () => ({}),
        deleteContext: () => {},
        MakeOnScreenGLSurface: surface('MakeOnScreenGLSurface'),
        MakeRenderTarget: surface('MakeRenderTarget'),
    };
    const wrapped = new Map<unknown, unknown>();
    const wrapFn = (fn: AnyFn, label: string) =>
        new Proxy(fn, {
            construct: (c, args) => track(Reflect.construct(c, args), `new ${label}`),
            apply: (f, _self, args) => track(f.apply(raw, args), label),
            get(c, k) {
                const v = Reflect.get(c, k);
                if (typeof v !== 'function' || k === 'prototype') return v;
                return (...args: unknown[]) => track(v.apply(c, args), `${label}.${String(k)}`);
            },
        });
    const namespace = (o: object, prefix: string): object =>
        new Proxy(o, {
            get(target, k) {
                if (prefix === '' && typeof k === 'string' && k in overrides) return overrides[k];
                const v = Reflect.get(target, k);
                if (typeof k !== 'string') return v;
                const plain =
                    !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
                if (typeof v !== 'function' && !plain) return v;
                if (!wrapped.has(v)) {
                    const label = `${prefix}${k}`;
                    wrapped.set(
                        v,
                        plain ? namespace(v, `${label}.`) : wrapFn(v as AnyFn, label),
                    );
                }
                return wrapped.get(v);
            },
        });
    return namespace(raw, '') as CanvasKit;
}

let raw: CanvasKit;
let ck: CanvasKit;
let wasm: Awaited<ReturnType<typeof init>>;

/** Load both wasm modules. Call once, in `beforeAll`. */
export async function setupRendering() {
    wasm = await init({
        module_or_path: readFileSync(resolve('packages/editor/engine/pkg/engine_bg.wasm')),
    });
    raw = await CanvasKitInit({
        locateFile: (f) => resolve('packages/editor/node_modules/canvaskit-wasm/bin', f),
    });
    trackDeletes(raw);
    ck = instrument(raw);
}

// ─── A renderer on an empty document ───

export interface Harness {
    scene: WasmScene;
    r: Renderer;
    engine: Engine;
    /** Send an event to the canvas's listeners. */
    dispatch(type: string, event?: unknown): void;
    /** Paint a frame and read it back. */
    frame(): Pixels;
}

export function makeRenderer(w = 200, h = 150): Harness {
    timers = [];
    const scene = new WasmScene(ck);
    const engine = new Engine();
    scene.engine = engine;
    scene.history = new History(50);
    scene.wasm = wasm;
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const canvas = {
        clientWidth: w,
        clientHeight: h,
        width: 0,
        height: 0,
        addEventListener(type: string, cb: (e: unknown) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(cb);
        },
        removeEventListener(type: string, cb: (e: unknown) => void) {
            listeners.get(type)?.delete(cb);
        },
    };
    const r = new Renderer(ck, canvas as unknown as HTMLCanvasElement, scene);
    scene.renderer = r;
    return {
        scene,
        r,
        engine,
        dispatch: (type, event = {}) => {
            for (const cb of listeners.get(type) ?? []) cb(event);
        },
        frame: () => {
            r.render();
            return readSurface(r);
        },
    };
}

// ─── Pixels ───

export interface Pixels {
    data: Uint8Array;
    w: number;
    h: number;
    at(x: number, y: number): number[];
}

function readImage(img: ReturnType<CanvasKit['MakeImage']>): Pixels {
    if (!img) throw new Error('no image');
    const w = img.width();
    const h = img.height();
    const data = img.readPixels(0, 0, {
        width: w,
        height: h,
        colorType: raw.ColorType.RGBA_8888,
        alphaType: raw.AlphaType.Unpremul,
        colorSpace: raw.ColorSpace.SRGB,
    }) as Uint8Array;
    img.delete();
    return { data, w, h, at: (x, y) => Array.from(data.slice((y * w + x) * 4, (y * w + x) * 4 + 4)) };
}

function readSurface(r: Renderer): Pixels {
    return readImage(r.surface!.makeImageSnapshot());
}

export async function readPng(blob: Blob | null): Promise<Pixels> {
    if (!blob) throw new Error('export produced nothing');
    return readImage(raw.MakeImageFromEncoded(new Uint8Array(await blob.arrayBuffer())));
}

/** A PNG file of `w`×`h` pixels, each `[r, g, b, a]` from `color`. */
export function pngBytes(w: number, h: number, color: (x: number, y: number) => number[]) {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(color(x, y), (y * w + x) * 4);
    const img = raw.MakeImage(
        {
            width: w,
            height: h,
            colorType: raw.ColorType.RGBA_8888,
            alphaType: raw.AlphaType.Unpremul,
            colorSpace: raw.ColorSpace.SRGB,
        },
        data,
        w * 4,
    )!;
    const bytes = img.encodeToBytes()!;
    img.delete();
    return bytes;
}

export type Match = (r: number, g: number, b: number, a: number) => boolean;
export const isRed: Match = (r, g, b, a) => r > 180 && g < 90 && b < 90 && a > 128;
export const isGreen: Match = (r, g, b, a) => g > 180 && r < 90 && b < 90 && a > 128;
export const isBlue: Match = (r, g, b, a) => b > 180 && r < 90 && g < 90 && a > 128;

/** Extent and number of the matching pixels, or null when there are none. */
export function extent(p: Pixels, match: Match) {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -1;
    let y1 = -1;
    let n = 0;
    for (let i = 0; i < p.w * p.h; i++) {
        const [r, g, b, a] = p.data.subarray(i * 4, i * 4 + 4);
        if (!match(r, g, b, a)) continue;
        n++;
        x0 = Math.min(x0, i % p.w);
        x1 = Math.max(x1, i % p.w);
        y0 = Math.min(y0, Math.floor(i / p.w));
        y1 = Math.max(y1, Math.floor(i / p.w));
    }
    return n > 0 ? { x0, y0, x1, y1, n } : null;
}

// ─── Scene building ───

export const RED = { r: 1, g: 0, b: 0, a: 1 };
export const GREEN = { r: 0, g: 1, b: 0, a: 1 };
export const BLUE = { r: 0, g: 0, b: 1, a: 1 };

export const stroke = (c: typeof RED, width: number, extra: object = {}) => ({
    paint: c,
    width,
    cap: 0,
    join: 0,
    dash_array: [],
    dash_offset: 0,
    miter_limit: 4,
    alignment: 'Center',
    ...extra,
});

/** Merge `patch` into a node's style, as an ordinary edit. */
export function setStyle(h: Harness, id: number, patch: object) {
    h.engine.set_node_style(id, JSON.stringify({ ...h.scene.getNodeStyle(id), ...patch }));
    h.scene.invalidateCache();
}

/** Add a filled rect with no stroke. */
export function addRect(h: Harness, x: number, y: number, w: number, ht: number, c = RED) {
    const id = h.engine.add_rect(x, y, w, ht);
    setStyle(h, id, { fills: [c], strokes: [] });
    return id;
}

/** Add a path through straight-line points. */
export function addPath(h: Harness, points: [number, number][], closed: boolean, patch: object) {
    const id = h.engine.add_path(
        JSON.stringify([
            { points: points.map(([x, y]) => ({ x, y, cp1: [x, y], cp2: [x, y] })), closed },
        ]),
    );
    setStyle(h, id, patch);
    return id;
}

/** Add Inter text in `c`. `align`: 0 left, 1 center, 2 right. */
export function addText(h: Harness, x: number, y: number, text: string, size: number, align = 0) {
    const id = h.engine.add_text(x, y, text, size);
    h.engine.set_text_properties(id, 'Inter', align, 1.2);
    setStyle(h, id, { fills: [RED], strokes: [] });
    return id;
}

/** The bytes of a real font file. A fresh buffer each time, as a load gives. */
export function interBytes(): ArrayBuffer {
    const b = readFileSync(resolve('packages/app/public/Inter.ttf'));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

/** Load Inter the way opening a document that embeds it does, in all faces. */
export function loadInter(faces: [weight: number, italic: boolean][] = ALL_FACES) {
    registerEmbeddedFaces(
        faces.map(([weight, italic]) => ({ family: 'Inter', weight, italic, bytes: interBytes() })),
    );
}
const ALL_FACES: [number, boolean][] = [
    [400, false],
    [700, false],
    [400, true],
    [700, true],
];
