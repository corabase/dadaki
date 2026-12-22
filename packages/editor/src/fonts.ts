/**
 * Font loading system for the vector editor.
 * Loads Google Fonts dynamically and registers them with CanvasKit.
 */
import type { CanvasKit } from 'canvaskit-wasm';
import { type FontMeta, lookupFont } from './font_catalog';

/**
 * Family assigned to newly created text. Needed because CanvasKit's RefDefault
 * typeface is not a sans-serif, so text created with an empty family renders in
 * a font that doesn't match the HTML edit overlay's `sans-serif` preview. Using
 * a concrete, loadable family makes the preview and the committed node agree.
 */
export const DEFAULT_TEXT_FONT = 'Inter';

/**
 * Which faces to fetch for a family, and from where.
 *
 * Not every family publishes 400 and 700: Instrument Serif is 400-only, Buda is
 * 300-only, Molle has no upright face at all. Asking the CDN for a face that
 * was never published costs a 404 per family per session and, worse, leaves the
 * family with no regular face and so no text on screen. The catalog says what
 * exists, so we ask only for that and snap each slot to the nearest real
 * weight.
 */
interface FacePlan {
    subset: string;
    regular: number;
    /** Null when the family has nothing heavier than its regular face. */
    bold: number | null;
    /** Whether to fetch a SEPARATE italic face — false for an italic-only
     *  family, whose italic is already its regular. */
    italic: boolean;
    /** True for an italic-only family, whose italic face IS its regular one. */
    italicOnly: boolean;
}

/** The weight in `weights` closest to `target`; ties go to the heavier face. */
function nearestWeight(weights: readonly number[], target: number): number {
    let best = weights[0];
    for (const w of weights) {
        if (Math.abs(w - target) <= Math.abs(best - target)) best = w;
    }
    return best;
}

function facePlan(meta: FontMeta | undefined): FacePlan {
    // A family the catalog has never heard of — an older document, or one saved
    // after the catalog was generated — keeps the old blind guess: latin 400
    // and 700, with 404s tolerated.
    if (!meta) {
        return { subset: 'latin', regular: 400, bold: 700, italic: true, italicOnly: false };
    }
    const regular = nearestWeight(meta.weights, 400);
    const bold = nearestWeight(meta.weights, 700);
    return {
        subset: meta.subset,
        regular,
        bold: bold > regular ? bold : null,
        italic: meta.hasItalic && meta.hasNormal,
        italicOnly: !meta.hasNormal,
    };
}

/**
 * The faces of one family. Named rather than positional: these used to be a
 * bare array indexed 0 = regular, 1 = bold, which silently mis-selects as soon
 * as a family publishes some faces but not others.
 */
export interface FontFaces {
    /** Null when a document embedded only some other face and this one has not
     *  been fetched (yet). */
    regular: ArrayBuffer | null;
    bold: ArrayBuffer | null;
    italic: ArrayBuffer | null;
    boldItalic: ArrayBuffer | null;
}

/** Cache of loaded faces per family. */
const fontDataCache = new Map<string, FontFaces>();

/** Google Fonts family name → fontsource CDN id (lowercase, hyphenated). */
function fontsourceId(fontFamily: string): string {
    return fontFamily.toLowerCase().replace(/\s+/g, '-');
}

/** Set of fonts currently being loaded (to avoid duplicate fetches). */
const loadingFonts = new Set<string>();

/** Families with nothing left to ask the CDN for: every face it publishes is
 *  cached, or was answered with a real 404. An entry in `fontDataCache` alone
 *  does not mean that — a document may have embedded one face of four. */
const settledFonts = new Set<string>();

/** Families whose last fetch failed for a reason that can pass (offline, a 5xx):
 *  how often in a row, and when they may be asked for again. The renderer asks
 *  on every frame it records, so without a pause an offline session would issue
 *  a burst of requests per frame. */
const retryAfter = new Map<string, { failures: number; at: number }>();
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/** Callbacks to invoke when a font finishes loading. */
const fontLoadCallbacks = new Set<() => void>();

function notifyFontsChanged() {
    for (const cb of [...fontLoadCallbacks]) cb();
}

// Back online: whatever failed may load now, so drop the pauses and have the
// listeners redraw — drawing is what asks for a missing face.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
        if (retryAfter.size === 0) return;
        retryAfter.clear();
        notifyFontsChanged();
    });
}

function faceSlot(weight: number, italic: boolean): keyof FontFaces {
    if (weight >= 600) return italic ? 'boldItalic' : 'bold';
    return italic ? 'italic' : 'regular';
}

/**
 * Register a callback that fires whenever a new font finishes loading.
 * The renderer uses this to trigger a repaint. Returns the unsubscribe.
 */
export function onFontLoaded(cb: () => void): () => void {
    fontLoadCallbacks.add(cb);
    return () => {
        fontLoadCallbacks.delete(cb);
    };
}

/**
 * Ensure a Google Font CSS link is added to the document head
 * (so the inline text editor uses the correct font).
 *
 * The requested axes come from the catalog: Google's css2 endpoint answers 400
 * Bad Request — and the overlay then falls back to a system face — for an
 * `ital` it does not publish, so asking every family for italic is not an
 * option.
 */
export function ensureFontCSS(fontFamily: string) {
    const linkId = `gfont-${fontFamily.replace(/\s+/g, '-')}`;
    if (document.getElementById(linkId)) return;
    const meta = lookupFont(fontFamily);
    const weights = meta
        ? [...new Set([nearestWeight(meta.weights, 400), nearestWeight(meta.weights, 700)])]
        : [400, 700];
    const axes = meta?.hasItalic
        ? `ital,wght@${[
              ...(meta.hasNormal ? weights.map((w) => `0,${w}`) : []),
              ...weights.map((w) => `1,${w}`),
          ].join(';')}`
        : `wght@${weights.join(';')}`;
    const link = document.createElement('link');
    link.id = linkId;
    link.rel = 'stylesheet';
    link.href = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(fontFamily)}:${axes}&display=swap`;
    document.head.appendChild(link);
}

/**
 * Make one family renderable in ordinary HTML, cheaply, for previewing it in a
 * list.
 *
 * `ensureFontCSS` is the wrong tool for a font picker: it adds a stylesheet
 * link per family, and scrolling a two-thousand-family list would leave that
 * many <link> elements and Google round-trips in the document. This registers a
 * single face straight from the same CDN the editor already fetches from.
 */
const previewFaces = new Set<string>();
export function ensurePreviewFace(fontFamily: string): void {
    if (previewFaces.has(fontFamily) || fontDataCache.has(fontFamily)) return;
    previewFaces.add(fontFamily);
    const meta = lookupFont(fontFamily);
    if (!meta || typeof FontFace === 'undefined') return;
    const plan = facePlan(meta);
    const style = plan.italicOnly ? 'italic' : 'normal';
    const url = `https://cdn.jsdelivr.net/fontsource/fonts/${meta.id}@latest/${plan.subset}-${plan.regular}-${style}.woff2`;
    try {
        const face = new FontFace(fontFamily, `url(${url})`, {
            weight: String(plan.regular),
            style,
            display: 'swap',
        });
        face.load()
            .then((f) => document.fonts.add(f))
            .catch(() => {
                /* a preview that won't load just renders in the fallback face */
            });
    } catch {
        /* ignore — preview only */
    }
}

/** One face request: its bytes, or why there are none. `absent` is the CDN
 *  saying the face does not exist; `failed` is anything that may pass. */
type FaceResult = ArrayBuffer | 'absent' | 'failed';

/**
 * Load a Google Font's binary data (for CanvasKit registration): every face the
 * family publishes that is not cached already. Faces a document embedded stay
 * as they are; only the missing ones are fetched.
 * Returns the regular face, or null if there is none (or a load is in flight).
 */
export async function loadGoogleFontData(fontFamily: string): Promise<ArrayBuffer | null> {
    const cachedRegular = () => fontDataCache.get(fontFamily)?.regular ?? null;
    // A family the CDN doesn't have must be remembered as absent. The renderer
    // asks for any unloaded family of every text node it draws, so without this
    // a document naming an unavailable font re-issues a failing request on
    // EVERY frame, forever.
    if (settledFonts.has(fontFamily)) return cachedRegular();
    if (loadingFonts.has(fontFamily)) return null; // already in progress
    const retry = retryAfter.get(fontFamily);
    if (retry && Date.now() < retry.at) return cachedRegular();

    loadingFonts.add(fontFamily);
    ensureFontCSS(fontFamily); // still needed for the HTML edit overlay (woff2 is fine there)

    // Fetch raw TTFs, NOT the Google Fonts CSS: for a modern browser
    // User-Agent that CSS resolves to woff2, which CanvasKit/FreeType can't
    // decode (renders tofu). The fontsource CDN serves plain TTF that
    // CanvasKit registers correctly.
    const id = fontsourceId(fontFamily);
    const plan = facePlan(lookupFont(fontFamily));
    const have = fontDataCache.get(fontFamily);
    const url = (w: number, style: 'normal' | 'italic') =>
        `https://cdn.jsdelivr.net/fontsource/fonts/${id}@latest/${plan.subset}-${w}-${style}.ttf`;
    const fetchTtf = async (
        slot: keyof FontFaces,
        w: number | null,
        style: 'normal' | 'italic',
    ): Promise<FaceResult> => {
        if (w === null || have?.[slot]) return 'absent'; // nothing to fetch
        try {
            const resp = await fetch(url(w, style));
            if (resp.ok) return await resp.arrayBuffer();
            return resp.status === 404 || resp.status === 410 ? 'absent' : 'failed';
        } catch {
            return 'failed';
        }
    };
    // Italic faces are fetched too: the renderer asks the paragraph API for
    // a slant, and without an italic face registered there is nothing for
    // it to select, so `italic: true` silently renders upright. Not every
    // family publishes one (Bebas Neue, for instance), hence the nulls.
    //
    // An italic-only family (Molle) has no upright face to fetch at all, so
    // its italic IS its regular — otherwise it would fail as unavailable.
    const upright = plan.italicOnly ? 'italic' : 'normal';
    const slots: (keyof FontFaces)[] = ['regular', 'bold', 'italic', 'boldItalic'];
    const results = await Promise.all([
        fetchTtf('regular', plan.regular, upright),
        fetchTtf('bold', plan.bold, upright),
        fetchTtf('italic', plan.italic ? plan.regular : null, 'italic'),
        fetchTtf('boldItalic', plan.italic ? plan.bold : null, 'italic'),
    ]);
    loadingFonts.delete(fontFamily);

    // Read the entry again: a document opened during the fetch may have
    // embedded faces of this family, and those win.
    const faces = fontDataCache.get(fontFamily) ?? emptyFaces();
    let added = false;
    results.forEach((result, i) => {
        if (typeof result === 'string' || faces[slots[i]]) return;
        faces[slots[i]] = result;
        added = true;
    });
    if (added) fontDataCache.set(fontFamily, faces);

    if (results.includes('failed')) {
        const failures = (retry?.failures ?? 0) + 1;
        const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (failures - 1));
        retryAfter.set(fontFamily, { failures, at: Date.now() + wait });
        console.warn(`[fonts] Could not reach the CDN for "${fontFamily}"; will retry`);
    } else {
        retryAfter.delete(fontFamily);
        settledFonts.add(fontFamily);
        if (!fontDataCache.has(fontFamily)) {
            console.warn(`[fonts] The CDN has no "${fontFamily}"`);
        }
    }

    // Notify listeners (renderer repaints)
    if (added) notifyFontsChanged();
    return cachedRegular();
}

function emptyFaces(): FontFaces {
    return { regular: null, bold: null, italic: null, boldItalic: null };
}

/** A CanvasKit font provider plus the faces already registered with it. */
export interface FontProviderState {
    provider: ReturnType<CanvasKit['TypefaceFontProvider']['Make']>;
    registered: Map<string, ArrayBuffer>;
}

/**
 * Bring a TypefaceFontProvider up to date with every loaded face, starting one
 * when `state` is null. Returns null if no fonts have been loaded yet.
 *
 * New faces are ADDED to the provider in hand. `registerFont` creates a native
 * typeface (with its own copy of the file) that CanvasKit never frees, so
 * building a provider from scratch per font load kept a copy of every face for
 * every load before it. Only a face whose bytes were replaced needs a fresh one:
 * a provider cannot forget a face.
 */
export function updateFontProvider(
    ck: CanvasKit,
    state: FontProviderState | null,
): FontProviderState | null {
    if (fontDataCache.size === 0) return state;
    const faces: [key: string, family: string, data: ArrayBuffer][] = [];
    for (const [name, f] of fontDataCache) {
        for (const slot of ['regular', 'bold', 'italic', 'boldItalic'] as const) {
            const data = f[slot];
            if (data) faces.push([`${slot}:${name}`, name, data]);
        }
    }
    let next = state;
    if (next && faces.some(([key, , data]) => (next?.registered.get(key) ?? data) !== data)) {
        next.provider.delete();
        next = null;
    }
    next ??= { provider: ck.TypefaceFontProvider.Make(), registered: new Map() };
    for (const [key, name, data] of faces) {
        if (next.registered.has(key)) continue;
        // All faces register under the SAME family name; the paragraph API
        // picks between them using each face's own weight/slant metadata.
        next.provider.registerFont(data, name);
        next.registered.set(key, data);
    }
    return next;
}

/**
 * Resolve once no font load is in flight.
 *
 * Font loading is async, but an agent's loop is create-then-render with no
 * pause in between — so without this, the first render after adding text
 * always shows the fallback face, and an agent judging its own work from that
 * image draws the wrong conclusion about weight and shape. Rendering awaits
 * this; interactive use doesn't need to, because a human's next frame comes
 * long after the fetch.
 *
 * Waits are bounded: a family that 404s or a machine that is offline must
 * degrade to the fallback face, not hang the render.
 */
export async function fontsSettled(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (loadingFonts.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
    }
}

/** Whether the face text of this weight/slant wants is cached — or, for a family
 *  that doesn't publish it, whether the family is loaded as far as it goes. */
export function isFontLoaded(fontFamily: string, weight = 400, italic = false): boolean {
    const faces = fontDataCache.get(fontFamily);
    if (!faces) return false;
    return faces[faceSlot(weight, italic)] !== null || settledFonts.has(fontFamily);
}

/** Get cached font data — the regular weight (or null). */
export function getFontData(fontFamily: string): ArrayBuffer | null {
    return fontDataCache.get(fontFamily)?.regular ?? null;
}

/** Get cached font data for a weight/slant, falling back to the nearest face
 *  the family actually publishes. Null if the family isn't loaded. */
export function getFontDataForWeight(
    fontFamily: string,
    weight: number,
    italic = false,
): ArrayBuffer | null {
    const faces = fontDataCache.get(fontFamily);
    if (!faces) return null;
    const { regular, bold, italic: slanted, boldItalic } = faces;
    const wantBold = weight >= 600;
    if (wantBold && italic) return boldItalic ?? bold ?? slanted ?? regular;
    if (wantBold) return bold ?? regular ?? boldItalic ?? slanted;
    if (italic) return slanted ?? regular ?? boldItalic ?? bold;
    return regular ?? bold ?? slanted ?? boldItalic;
}

// ─── Document embedding ─────────────────────────────────────────────────────
//
// A saved document embeds the faces its text uses, so it renders identically
// offline and stays correct if the CDN later reissues a family with different
// metrics. These two functions are the save and load ends of that.

/**
 * The bytes for one face, fetching the family first if it isn't loaded yet.
 * Used when saving, to embed exactly the faces the document needs. Null when the
 * face exists but could not be fetched: a stand-in would be embedded AS that
 * face, and the document would open with it for good.
 */
export async function getFaceBytes(
    fontFamily: string,
    weight: number,
    italic = false,
): Promise<ArrayBuffer | null> {
    if (!isFontLoaded(fontFamily, weight, italic)) {
        retryAfter.delete(fontFamily); // a save asks once, whatever the redraws are waiting for
        await loadGoogleFontData(fontFamily);
        // `loadGoogleFontData` returns null while a fetch is already in flight
        // for this family, so wait for whichever request is running to land
        // rather than reporting the face as unavailable.
        await fontsSettled();
        if (!isFontLoaded(fontFamily, weight, italic)) return null;
    }
    return getFontDataForWeight(fontFamily, weight, italic);
}

function sameBytes(a: ArrayBuffer | null, b: ArrayBuffer): boolean {
    if (!a || a.byteLength !== b.byteLength) return false;
    const x = new Uint8Array(a);
    const y = new Uint8Array(b);
    return x.every((v, i) => v === y[i]);
}

/** One face as embedded in a document. */
export interface EmbeddedFace {
    family: string;
    weight: number;
    italic: boolean;
    bytes: ArrayBuffer;
}

/**
 * Register faces carried inside a document, so its text renders correctly with
 * no network round-trip.
 *
 * Embedded faces take precedence over anything the CDN would serve: the whole
 * point is that the document looks the way its author saw it. Returns the
 * number of families affected, so the caller knows whether to rebuild the
 * renderer's font provider.
 */
export function registerEmbeddedFaces(faces: EmbeddedFace[]): number {
    const touched = new Set<string>();
    for (const face of faces) {
        if (!face.bytes || face.bytes.byteLength === 0) continue;
        // Only the slot this face fills: the others stay empty, so whoever needs
        // one of them still fetches it.
        const existing = fontDataCache.get(face.family) ?? emptyFaces();
        const slot = faceSlot(face.weight, face.italic);
        // Same file as before (the document was reopened): keep the buffer in
        // hand, so nothing downstream takes it for a replaced face.
        if (!sameBytes(existing[slot], face.bytes)) existing[slot] = face.bytes;
        fontDataCache.set(face.family, existing);
        touched.add(face.family);
    }
    if (touched.size) notifyFontsChanged();
    return touched.size;
}
