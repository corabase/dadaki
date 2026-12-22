/// <reference types="node" />
/**
 * A real WasmScene and UIEngine for tests, in jsdom. Not part of the app.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { vi } from 'vitest';
import init, { Engine, History } from '../engine/pkg/engine';
import chromeHtml from '../src/chrome.html?raw';
import { UIEngine } from '../src/ui';
import { WasmScene } from '../src/wasm_scene';

let wasmModule: any;

/** Load the engine once and stand in for the 2D canvas jsdom doesn't have. */
export async function setupEditorTests(): Promise<void> {
    wasmModule = await init({
        module_or_path: readFileSync(resolve('packages/editor/engine/pkg/engine_bg.wasm')),
    } as any);
    // Imported text asks a CDN for its font; tests stay offline.
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const answers: Record<string, unknown> = {
        measureText: (t: string) => ({ width: t.length * 8 }),
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    };
    const context = new Proxy(
        {},
        {
            get: (_t, k) => answers[k as string] ?? (() => ({ addColorStop() {} })),
            set: () => true,
        },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => context) as any);
}

export function makeScene(): any {
    const scene: any = new WasmScene({} as never);
    scene.engine = new Engine();
    scene.history = new History(50);
    scene.wasm = wasmModule;
    return scene;
}

export function makeEditor(): { scene: any; ui: any } {
    const scene = makeScene();
    document.body.innerHTML = chromeHtml;
    return { scene, ui: new UIEngine({} as any, scene) as any };
}

/** Every node in the document, in id order. */
export function allNodes(scene: any): any[] {
    return Object.entries(scene.getSceneData().nodes)
        .map(([id, node]: any) => ({ id: Number(id), ...node }))
        .sort((a, b) => a.id - b.id);
}
