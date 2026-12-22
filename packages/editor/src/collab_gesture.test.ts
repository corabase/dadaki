/** A collaborator's update arriving while this user is in the middle of something,
 *  through the real InputManager and DocumentManager. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../engine/pkg/engine';
import { loadEngine, polyline, setupInput } from '../test/input_test_harness';
import { DocumentManager } from './document_manager';
import { PersistenceManager } from './persistence';

let wasm: { memory: WebAssembly.Memory };
beforeAll(async () => {
    wasm = await loadEngine();
});
beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(PersistenceManager, 'saveManifest').mockResolvedValue();
    vi.spyOn(PersistenceManager, 'saveDocument').mockResolvedValue();
});

/** This user's editor, and what a peer sends after changing the same document. */
function setup() {
    const s = setupInput(wasm);
    const dm = new DocumentManager(
        s.scene,
        Object.assign(s.ui, { setZoom() {}, parseSVG() {} }) as never,
        s.input,
        Object.assign(s.view, { fitToArtboard() {}, editingTextId: null }) as never,
        { activeDoc: null, refreshChrome() {} } as never,
        { render() {} } as never,
        () => {},
    );
    dm.create('Shared');
    const fromPeer = (edit: (e: Engine) => void) => {
        const peer = new Engine();
        peer.load_document(s.e.serialize_proto());
        edit(peer);
        return peer.serialize_proto();
    };
    return { s, dm, fromPeer };
}

describe('a peer’s update during a gesture', () => {
    it.each<[string, [number, number], [number, number]]>([
        ['a move', [50, 50], [90, 90]],
        ['a resize', [100, 100], [160, 160]],
    ])('waits for %s to finish, then arrives whole', (_name, from, to) => {
        const { s, dm, fromPeer } = setup();
        const mine = s.e.add_rect(0, 0, 100, 100);
        const theirs = s.e.add_rect(300, 0, 50, 50);
        s.scene.invalidateCache();
        s.select(mine);
        const bytes = fromPeer((e) => e.move_node(theirs, 0, 200));

        s.down(...from);
        s.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
        expect(dm.applyRemoteScene(bytes)).toBe(false);
        s.move(...to);
        s.up(...to);
        expect(s.bounds(mine)).not.toEqual([0, 0, 100, 100]);

        expect(dm.applyRemoteScene(bytes)).toBe(true);
        expect(s.bounds(theirs)).toEqual([300, 200, 350, 250]);
    });

    it('is taken while the pointer merely hovers or rests', () => {
        const { s, dm, fromPeer } = setup();
        const id = s.e.add_rect(0, 0, 100, 100);
        s.scene.invalidateCache();
        s.click(50, 50);
        s.move(60, 60);
        expect(dm.applyRemoteScene(fromPeer((e) => e.move_node(id, 10, 0)))).toBe(true);
        expect(s.bounds(id)).toEqual([10, 0, 110, 100]);
    });
});

describe('a peer’s update while editing a path', () => {
    const editing = () => {
        const t = setup();
        const id = t.s.scene.addPath(
            polyline([
                [0, 0],
                [100, 0],
                [100, 100],
            ]),
        );
        t.s.select(id);
        t.s.ui.activeTool = 'direct';
        t.s.input.enterPathEditMode(id);
        expect(t.s.input.editingNodeId).toBe(id);
        return { ...t, id };
    };

    it('is what the next anchor drag starts from', () => {
        const { s, dm, fromPeer, id } = editing();
        expect(dm.applyRemoteScene(fromPeer((e) => e.move_node(id, 0, 50)))).toBe(true);
        s.drag(100, 150, 140, 190);
        const [first, , last] = s.anchors(id);
        expect(first).toEqual([0, 50]);
        expect(last).toEqual([140, 190]);
    });

    it('leaves path editing when the peer deleted the path', () => {
        const { s, dm, fromPeer, id } = editing();
        expect(dm.applyRemoteScene(fromPeer((e) => e.remove_node(id)))).toBe(true);
        expect(s.input.editingNodeId).toBeNull();
    });
});
