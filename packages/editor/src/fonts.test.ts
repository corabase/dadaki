/**
 * Which faces of a family are really loaded, as opposed to standing in for one
 * that isn't. Every test uses its own family: the caches are per session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    getFaceBytes,
    getFontDataForWeight,
    isFontLoaded,
    loadGoogleFontData,
    onFontLoaded,
    registerEmbeddedFaces,
} from './fonts';

type Reply = 'ok' | 'offline' | number;
let requests: string[];
let reply: (file: string) => Reply;

beforeEach(() => {
    requests = [];
    reply = () => 'ok';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (url: string) => {
        const file = url.split('/').pop()!;
        requests.push(file);
        const r = reply(file);
        if (r === 'offline') throw new TypeError('Failed to fetch');
        if (r !== 'ok') return { ok: false, status: r };
        return { ok: true, status: 200, arrayBuffer: async () => bytes(file) };
    });
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const bytes = (tag: string) => new TextEncoder().encode(tag).buffer as ArrayBuffer;
const text = (b: ArrayBuffer | null) => b && new TextDecoder().decode(b);
const embed = (family: string, weight: number, italic = false) =>
    registerEmbeddedFaces([{ family, weight, italic, bytes: bytes(`embedded-${weight}`) }]);

describe('a family a document embedded one face of', () => {
    it('fetches the bold it is missing instead of passing Regular off as it', async () => {
        embed('Lora', 400);
        expect(isFontLoaded('Lora', 700)).toBe(false);
        expect(text(await getFaceBytes('Lora', 700))).toBe('latin-700-normal.ttf');
        expect(text(await getFaceBytes('Lora', 400, true))).toBe('latin-400-italic.ttf');
    });

    it('fetches the regular when only bold was embedded', async () => {
        embed('Arvo', 700);
        expect(isFontLoaded('Arvo')).toBe(false);
        expect(text(await getFaceBytes('Arvo', 400))).toBe('latin-400-normal.ttf');
    });

    it('never replaces the embedded face, or asks for it', async () => {
        embed('Bitter', 400);
        await loadGoogleFontData('Bitter');
        expect(requests).not.toContain('latin-400-normal.ttf');
        expect(text(getFontDataForWeight('Bitter', 400))).toBe('embedded-400');
    });

    it('keeps a face that was embedded while the fetch ran', async () => {
        const loading = loadGoogleFontData('Karla');
        embed('Karla', 400);
        await loading;
        expect(text(getFontDataForWeight('Karla', 400))).toBe('embedded-400');
        expect(text(getFontDataForWeight('Karla', 700))).toBe('latin-700-normal.ttf');
    });

    it('is not fetched for text that only needs that face', () => {
        embed('Rubik', 400);
        expect(isFontLoaded('Rubik')).toBe(true);
    });
});

describe('a request that fails', () => {
    it('is not repeated after a real 404', async () => {
        vi.useFakeTimers();
        reply = () => 404;
        await loadGoogleFontData('No Such Family');
        const n = requests.length;
        vi.advanceTimersByTime(3_600_000);
        await loadGoogleFontData('No Such Family');
        expect(requests).toHaveLength(n);
    });

    it.each<Reply>(['offline', 503])('is retried after a pause (%s)', async (failure) => {
        vi.useFakeTimers();
        const family = failure === 503 ? 'Cabin' : 'Dosis';
        reply = () => failure;
        await loadGoogleFontData(family);
        const n = requests.length;

        reply = () => 'ok';
        await loadGoogleFontData(family); // the very next frame
        expect(requests).toHaveLength(n);

        vi.advanceTimersByTime(5_000);
        expect(text(await loadGoogleFontData(family))).toBe('latin-400-normal.ttf');
    });

    it('is retried as soon as the browser is back online', async () => {
        reply = () => 'offline';
        await loadGoogleFontData('Exo');
        const redraw = vi.fn();
        const off = onFontLoaded(redraw);
        window.dispatchEvent(new Event('online'));
        expect(redraw).toHaveBeenCalled();
        off();
        reply = () => 'ok';
        expect(await loadGoogleFontData('Exo')).not.toBeNull();
    });

    it('only leaves out the face that failed, and says so to a save', async () => {
        reply = (file) => (file.includes('700') ? 'offline' : 'ok');
        expect(text(await loadGoogleFontData('Oswald'))).toBe('latin-400-normal.ttf');
        expect(await getFaceBytes('Oswald', 700)).toBeNull();
        reply = () => 'ok';
        expect(text(await getFaceBytes('Oswald', 700))).toBe('latin-700-normal.ttf');
    });

    it('still gives a save the nearest face of a family with no bold', async () => {
        expect(text(await getFaceBytes('Instrument Serif', 700))).toBe('latin-400-normal.ttf');
    });
});
