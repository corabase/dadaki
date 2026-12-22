/**
 * Test-only: an InputManager driving the REAL wasm Engine through WasmScene,
 * with the DOM/GL collaborators faked. Coordinates given to the pointer helpers
 * are WORLD coordinates; they are converted through the fake view's zoom/pan.
 */
/// <reference types="node" />

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import CanvasKitInit, { type CanvasKit } from 'canvaskit-wasm';
import init, { Engine, History } from '../engine/pkg/engine';
import { GuidesController } from '../src/guides';
import { InputManager } from '../src/input';
import type { Renderer } from '../src/renderer';
import type { Subpath } from '../src/types';
import type { UIEngine } from '../src/ui';
import { WasmScene } from '../src/wasm_scene';

type Mods = Partial<Record<'shiftKey' | 'altKey' | 'metaKey' | 'ctrlKey', boolean>> & {
    detail?: number;
};

export async function loadEngine() {
    return init({
        module_or_path: readFileSync(resolve('packages/editor/engine/pkg/engine_bg.wasm')),
    });
}

export function loadCanvasKit(): Promise<CanvasKit> {
    return CanvasKitInit({
        locateFile: (f) =>
            resolve('packages/editor/node_modules/canvaskit-wasm/bin', f),
    });
}

export interface HarnessOptions {
    tool?: string;
    zoom?: number;
    ck?: CanvasKit;
}

export function setupInput(
    wasm: { memory: WebAssembly.Memory },
    { tool = 'selection', zoom = 1, ck }: HarnessOptions = {},
) {
    const scene = new WasmScene((ck ?? {}) as never);
    scene.engine = new Engine();
    scene.history = new History(50);
    scene.wasm = wasm;

    const view = {
        zoom,
        pan: { x: 0, y: 0 },
        dpr: 1,
        ck,
        requestRender() {},
        notifyViewChange() {},
        noteViewGesture() {},
        onViewChange() {},
        clearImageCache() {},
        beginDragLayerCache: () => false,
        setDragMovingRoots() {},
        endDragLayerCache() {},
        invalidateGroupSpriteFor() {},
        invalidateAllGroupSprites() {},
        invalidateRenderCaches() {},
        invalidateNodeCaches() {},
        getPathLocalBounds: (id: number) =>
            view.calculatePathBounds({ subpaths: scene.getResolvedSubpaths(id) }),
        calculatePathBounds(p: { subpaths: Subpath[] }) {
            const pts = p.subpaths.flatMap((s) => s.points);
            return {
                minX: Math.min(...pts.map((q) => q.x)),
                minY: Math.min(...pts.map((q) => q.y)),
                maxX: Math.max(...pts.map((q) => q.x)),
                maxY: Math.max(...pts.map((q) => q.y)),
            };
        },
        getTextLocalBounds: () => null,
        hoverEdgeId: -1,
        hoverFaceId: -1,
        selectedArtboardId: null as number | null,
        artboardHandleHitTest: () => null,
        artboardLabelHitTest: () => null,
        sampleScreenColor: () => null,
    };
    const ui = {
        activeTool: tool,
        toolLocked: false,
        ck,
        setActiveTool(t: string) {
            ui.activeTool = t;
            if (input.currentPathPoints.length > 0) input.finalizePenPath();
            if (input.editingNodeId !== null) input.exitEditMode();
            ui.activeTool = t;
        },
        setActiveRegion() {},
        syncWithSelection() {},
        updateLayerList() {},
        updateLayerSelection() {},
        revealSelection() {},
        revealSelectionIfChanged() {},
        showContextMenu() {},
        hideContextMenu() {},
        refreshArtboardPanel() {},
        applyToolCursor() {},
        collapseSubtreeByDefault() {},
        getCurrentStyle: () =>
            JSON.stringify({
                fills: [{ r: 1, g: 0, b: 0, a: 1 }],
                strokes: [],
                opacity: 1,
                blend_mode: 0,
                fill_rule: 0,
                corner_radius: 0,
                effects: [],
            }),
        contextBar: { refresh() {} },
        gradientEdit: { isActive: () => false, hitTest: () => null, clear() {} },
        meshEdit: { isActive: () => false, selectedVertices: new Set() },
    };
    const input: InputManager = new InputManager(
        document.createElement('canvas'),
        scene,
        ui as unknown as UIEngine,
        view as unknown as Renderer,
    );
    scene.renderer = view as unknown as Renderer;

    const engine = () => scene.engine!;
    const ev = (x: number, y: number, mods: Mods = {}) =>
        ({
            clientX: x * view.zoom + view.pan.x,
            clientY: y * view.zoom + view.pan.y,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false,
            button: 0,
            detail: 1,
            preventDefault() {},
            stopPropagation() {},
            ...mods,
        }) as unknown as MouseEvent;
    const down = (x: number, y: number, m?: Mods) => input.onMouseDown(ev(x, y, m));
    const move = (x: number, y: number, m?: Mods) => input.onMouseMove(ev(x, y, m));
    const up = (x: number, y: number, m?: Mods) => input.onMouseUp(ev(x, y, m));
    const click = (x: number, y: number, m?: Mods) => {
        down(x, y, m);
        up(x, y, m);
    };
    const drag = (x0: number, y0: number, x1: number, y1: number, m?: Mods) => {
        down(x0, y0, m);
        move((x0 + x1) / 2, (y0 + y1) / 2, m);
        move(x1, y1, m);
        up(x1, y1, m);
    };
    const key = (k: string, mods: Mods = {}) =>
        input.onKeyDown({
            key: k,
            code: k.length === 1 ? `Key${k.toUpperCase()}` : k,
            shiftKey: false,
            altKey: false,
            metaKey: false,
            ctrlKey: false,
            target: document.body,
            preventDefault() {},
            stopPropagation() {},
            ...mods,
        } as unknown as KeyboardEvent);

    /** Give the InputManager a real GuidesController without its ruler DOM. */
    const withGuides = () => {
        const guides = Object.assign(Object.create(GuidesController.prototype), {
            scene,
            renderer: view,
            input,
            visible: true,
            gridSnap: false,
            gridSize: 50,
            isOverRuler: () => false,
        }) as GuidesController;
        input.guides = guides;
        return guides;
    };

    return {
        scene,
        input,
        ui,
        view,
        withGuides,
        ev,
        down,
        move,
        up,
        click,
        drag,
        key,
        get e() {
            return engine();
        },
        select(...ids: number[]) {
            engine().clear_selection();
            for (const id of ids) engine().select_node(id, true);
        },
        selection: () => Array.from(engine().get_selection()),
        roots: () => Array.from(scene.getRootNodes()),
        bounds: (id: number) =>
            Array.from(scene.getNodeBounds(id)).map((v) => Math.round(v * 100) / 100),
        /** First subpath's anchors in world space. */
        anchors(id: number): [number, number][] {
            const t = scene.getTransform(id);
            const round = (v: number) => Math.round(v * 1000) / 1000 + 0;
            return scene
                .getNodeGeometry(id)!
                .Path!.subpaths[0].points.map((p) => [
                    round(t[0] * p.x + t[1] * p.y + t[2]),
                    round(t[3] * p.x + t[4] * p.y + t[5]),
                ]);
        },
        undoLen: () => scene.history!.undo_len(),
        redoLen: () => scene.history!.redo_len(),
        /** Leave one step on the redo stack, to see whether something drops it. */
        primeRedo(id: number) {
            scene.setNodeName(id, 'renamed');
            scene.undo();
        },
        handle(type: string) {
            const { frameHandles } = input as unknown as {
                frameHandles(f: unknown): { type: string; x: number; y: number }[];
            };
            return frameHandles
                .call(input, input.getSelectionFrame()!)
                .find((c) => c.type === type)!;
        },
    };
}

/** One corner-only subpath through `pts`, as the engine's JSON. */
export function polyline(pts: [number, number][], closed = false): string {
    return JSON.stringify([
        { closed, points: pts.map(([x, y]) => ({ x, y, cp1: [x, y], cp2: [x, y] })) },
    ]);
}
