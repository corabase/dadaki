/**
 * Structural edits — group, cut, paste, duplicate, delete, text on a path — and
 * what they must leave behind: groups that measure what they hold, copies that
 * are whole, and one undo step per edit.
 *
 * The first test is the broad one. Everything the engine caches (transforms,
 * the spatial index, group bounds) is rebuilt from nothing when a snapshot
 * loads, so an engine that has been edited for a while must agree with a fresh
 * one holding the same document. Any edit that forgets to refresh something
 * shows up as a difference.
 */
/// <reference types="node" />

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import init, { Engine, History } from '../engine/pkg/engine';
import { WasmScene } from './wasm_scene';

let wasmModule: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasmModule = await init({
        module_or_path: readFileSync(resolve('packages/editor/engine/pkg/engine_bg.wasm')),
    });
});

function makeScene(): WasmScene {
    const scene = new WasmScene({} as never);
    scene.engine = new Engine();
    scene.history = new History(50);
    scene.wasm = wasmModule;
    return scene;
}

const bounds = (scene: WasmScene, id: number) =>
    Array.from(scene.getNodeBounds(id), (v) => Math.round(v * 100) / 100);

function allIds(scene: WasmScene): number[] {
    const out: number[] = [];
    const walk = (ids: ArrayLike<number>) => {
        for (const id of Array.from(ids)) {
            out.push(id);
            walk(scene.getNodeChildren(id));
        }
    };
    walk(scene.getRootNodes());
    return out;
}

function mulberry32(seed: number) {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe('an edited engine agrees with a freshly loaded one', () => {
    it.each([1, 2, 3, 4, 5, 6])('through 60 random edits (seed %i)', (seed) => {
        const rnd = mulberry32(seed);
        const scene = makeScene();
        const e = scene.engine!;
        for (let i = 0; i < 8; i++) {
            if (i % 2) e.add_rect(rnd() * 300, rnd() * 300, 10 + rnd() * 60, 10 + rnd() * 60);
            else e.add_ellipse(rnd() * 300, rnd() * 300, 10 + rnd() * 40, 10 + rnd() * 40);
        }
        const pick = (n: number) => {
            const ids = allIds(scene);
            const out = new Set<number>();
            for (let i = 0; i < n && ids.length; i++) out.add(ids[Math.floor(rnd() * ids.length)]);
            return Array.from(scene.dedupSelection([...out]));
        };
        const edits: Record<string, () => void> = {
            move: () => {
                for (const id of pick(2)) scene.moveNode(id, rnd() * 40 - 20, rnd() * 40 - 20);
            },
            batch: () =>
                scene.batchTransforms(() => {
                    for (const id of pick(4)) scene.moveNode(id, rnd() * 40 - 20, 5);
                }),
            rotate: () => {
                for (const id of pick(1)) e.set_node_rotation(id, rnd() * 180);
            },
            resize: () => {
                for (const id of pick(1)) e.resize_node(id, 10 + rnd() * 80, 10 + rnd() * 80);
            },
            group: () => {
                const ids = pick(3);
                if (ids.length > 1) scene.groupSelected(ids);
            },
            ungroup: () => {
                const g = allIds(scene).find((id) => scene.getNodeType(id) === 3);
                if (g !== undefined) e.ungroup_node(g);
            },
            remove: () => {
                if (allIds(scene).length > 6) scene.removeNodes(pick(1));
            },
            cutPaste: () => {
                scene.cutNodes(pick(2));
                scene.pasteClipboard(5, 5);
            },
            duplicate: () => {
                if (allIds(scene).length < 40) for (const id of pick(1)) scene.duplicateNode(id);
            },
            convert: () => {
                for (const id of pick(1)) scene.convertToPath(id);
            },
            undo: () => scene.undo(),
        };
        const names = Object.keys(edits);
        for (let step = 0; step < 60; step++) {
            const name = names[Math.floor(rnd() * names.length)];
            edits[name]();
            const fresh = new Engine();
            expect(fresh.deserialize_scene(e.serialize_scene())).toBe(true);
            for (const id of allIds(scene)) {
                const live = e.get_node_bounds(id);
                const loaded = fresh.get_node_bounds(id);
                for (let k = 0; k < 4; k++) {
                    if (Math.abs(live[k] - loaded[k]) > 0.05) {
                        expect(Array.from(live), `node ${id} after ${name} #${step}`).toEqual(
                            Array.from(loaded),
                        );
                    }
                }
            }
            fresh.free();
        }
    });
});

describe('grouping', () => {
    it('keeps the stacking order, whatever order things were clicked in', () => {
        const scene = makeScene();
        const [a, b, c] = [0, 1, 2].map((i) => scene.engine!.add_rect(i * 10, 0, 20, 20));
        const g = scene.groupSelected([c, a, b]);
        expect(Array.from(scene.getNodeChildren(g))).toEqual([a, b, c]);
    });

    it('shrinks the group a member left', () => {
        const scene = makeScene();
        const [a, b, c] = [0, 100, 200].map((x) => scene.engine!.add_rect(x, 0, 10, 10));
        const g = scene.groupNodes([a, b, c]);
        scene.removeNodes([c]);
        expect(bounds(scene, g)).toEqual([0, 0, 110, 10]);
        scene.cutNodes([b]);
        expect(bounds(scene, g)).toEqual([0, 0, 10, 10]);
    });
});

describe('copies are whole', () => {
    const line =
        '[{"points":[{"x":0,"y":0,"cp1":[0,0],"cp2":[0,0]},{"x":90,"y":0,"cp1":[90,0],"cp2":[90,0]}],"closed":false}]';

    it('arrowheads survive duplicate and cut/paste', () => {
        const scene = makeScene();
        const id = scene.engine!.add_path(line);
        scene.setNodeMarker(id, 'end', 'arrow');
        const copy = scene.duplicateNode(id);
        expect(scene.getNodeMarkers(copy)?.end).toBe('arrow');
        scene.cutNodes([id]);
        const [pasted] = scene.pasteClipboard(0, 0);
        expect(scene.getNodeMarkers(pasted)?.end).toBe('arrow');
    });

    it('text in a duplicated group flows along the copy of its path', () => {
        const scene = makeScene();
        const path = scene.engine!.add_path(line);
        const text = scene.engine!.add_text(0, 0, 'hello', 12);
        scene.setTextPath(text, path);
        const copy = scene.duplicateNode(scene.groupNodes([path, text]));
        const [path2, text2] = Array.from(scene.getNodeChildren(copy));
        expect(scene.getTextPathLinks().get(text2)).toBe(path2);
        expect(scene.getTextPathLinks().get(text)).toBe(path);
    });
});

describe('undo', () => {
    it('putting text on a path is one step', () => {
        const scene = makeScene();
        const path = scene.engine!.add_rect(0, 0, 100, 100);
        const text = scene.engine!.add_text(300, 300, 'hello', 12);
        const before = scene.history!.undo_len();
        scene.setTextPath(text, path);
        expect(scene.history!.undo_len() - before).toBe(1);
        scene.undo();
        expect(scene.getTextPathLinks().size).toBe(0);
    });

    it('an edit that changed nothing does not cost a keypress', () => {
        const scene = makeScene();
        const id = scene.engine!.add_rect(0, 0, 10, 10);
        scene.saveMoveHistory();
        scene.moveNode(id, 50, 0);
        scene.saveMoveHistory(); // two edits that turn out to do nothing
        scene.saveMoveHistory();
        scene.undo();
        expect(bounds(scene, id)).toEqual([0, 0, 10, 10]);
        scene.redo();
        expect(bounds(scene, id)).toEqual([50, 0, 60, 10]);
    });

    it('refusing to convert a group leaves it, undo and redo alone', () => {
        const scene = makeScene();
        const a = scene.engine!.add_rect(0, 0, 10, 10);
        const b = scene.engine!.add_rect(20, 0, 10, 10);
        const g = scene.groupNodes([a, b]);
        scene.saveMoveHistory();
        scene.moveNode(g, 5, 0);
        scene.undo();
        const [undo, redo] = [scene.history!.undo_len(), scene.history!.redo_len()];
        expect(scene.convertToPath(g)).toBe(false);
        expect([scene.history!.undo_len(), scene.history!.redo_len()]).toEqual([undo, redo]);
        expect(scene.getNodeType(g)).toBe(3);
    });

    it('a picture is not copied into every step, and comes back when undone', () => {
        const scene = makeScene();
        const bytes = new Uint8Array(2_000_000).map((_, i) => (i * 7919) & 255);
        const img = scene.engine!.register_image(bytes, 'image/png');
        const id = scene.engine!.add_image(0, 0, 100, 100, img);
        expect(scene.serializeScene().length).toBeLessThan(10_000);
        for (let i = 0; i < 5; i++) {
            scene.saveMoveHistory();
            scene.moveNode(id, 1, 0);
        }
        scene.removeNodes([id]);
        scene.undo();
        expect(scene.engine!.get_image_bytes(img).length).toBe(bytes.length);
    });
});

describe('what counts as an edit to the document', () => {
    it('guides do, exporting a selection does not', () => {
        const scene = makeScene();
        const id = scene.engine!.add_rect(0, 0, 10, 10);
        scene.engine!.add_rect(20, 0, 10, 10);
        const start = scene.changeCounter;
        scene.withOnlyVisible([id], () => null);
        expect(scene.changeCounter).toBe(start);
        scene.addGuide('x', 40);
        expect(scene.changeCounter).toBeGreaterThan(start);
    });
});
