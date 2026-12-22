/// <reference types="node" />
/**
 * Nothing the user made is lost or written over: saving across tab switches,
 * documents that can't be read, sessions that end abruptly, storage that fails.
 * Real engines and a working in-memory store stand behind the managers.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine } from '../engine/pkg/engine';
import { makeScene, setupEditorTests } from '../test/test_editor';
import { DocumentManager } from './document_manager';
import { FileIO } from './file_io';
import { FileService } from './file_service';
import { setLoadReporters } from './load_status';
import { PersistenceManager } from './persistence';

beforeAll(setupEditorTests);

let docs: Map<string, any>;
let backups: any[];
let manifest: any;
let legacy: Uint8Array | null;
let failures: string[];

beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    docs = new Map();
    backups = [];
    manifest = null;
    legacy = null;
    failures = [];
    setLoadReporters({ failure: (m: string) => failures.push(m) });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(PersistenceManager, 'saveManifest').mockImplementation(async (m) => {
        manifest = structuredClone(m);
    });
    vi.spyOn(PersistenceManager, 'saveDocument').mockImplementation(async (d) => {
        docs.set(d.id, d);
    });
    vi.spyOn(PersistenceManager, 'deleteDocument').mockImplementation(async (id) => {
        docs.delete(id);
    });
    vi.spyOn(PersistenceManager, 'loadManifest').mockImplementation(async () => manifest);
    vi.spyOn(PersistenceManager, 'loadAllDocuments').mockImplementation(async () => [
        ...docs.values(),
    ]);
    vi.spyOn(PersistenceManager, 'loadLegacyScene').mockImplementation(async () => legacy);
    vi.spyOn(PersistenceManager, 'clearLegacyScene').mockImplementation(async () => {
        legacy = null;
    });
    vi.spyOn(PersistenceManager, 'saveBackup').mockImplementation(async (b) => {
        backups.push(b);
    });
});

function makeManager(parseSVG: any = async () => {}) {
    const scene = makeScene();
    const ui: any = { setZoom() {}, updateLayerList() {}, syncWithSelection() {}, parseSVG };
    const input: any = {
        exitEditMode() {},
        commitActiveTextEdit() {},
        cancelGesture: () => false,
        gestureInFlight: () => false,
        adoptReplacedDocument() {},
        currentPathPoints: [],
    };
    const renderer: any = {
        zoom: 1,
        pan: { x: 0, y: 0 },
        fitToArtboard() {},
        notifyViewChange() {},
    };
    const files = new FileService(scene, ui, null as any);
    const tabs: any = { render() {} };
    const dm = new DocumentManager(scene, ui, input, renderer, files, tabs, () => {});
    return { dm, scene, files };
}

const bytesOf = (rects: number) => {
    const e = new Engine();
    for (let i = 0; i < rects; i++) e.add_rect(i * 20, 0, 10, 10);
    return new Uint8Array(e.serialize_proto());
};
const rectsIn = (bytes: Uint8Array) => {
    const e = new Engine();
    e.load_document(bytes);
    return e.get_root_nodes().length;
};
const store = (id: string, bytes: Uint8Array, extra = {}) =>
    docs.set(id, { id, name: id, bytes, handle: null, updatedAt: 1, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 5));
const fakeTime = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
const pickedFile = (name: string, text: string) => {
    const file: any = new File([text], name);
    file.text = async () => text;
    file.arrayBuffer = async () => new TextEncoder().encode(text).buffer;
    return { file, handle: null } as any;
};

describe('saving', () => {
    it('gives the file to the document that was saved, not the tab open by then', async () => {
        const { dm, scene, files } = makeManager();
        const a = dm.create('A');
        const b = dm.create('B');
        scene.addRect(0, 0, 5, 5);
        dm.activate(a.id);
        scene.addRect(0, 0, 5, 5);
        let finish = () => {};
        vi.spyOn(FileIO, 'saveDadaki').mockImplementation(async () => {
            await new Promise<void>((r) => {
                finish = r;
            });
            return { handle: { name: 'drawing.dadaki' } as any };
        });
        const saving = files.saveActive();
        await settle();
        dm.activate(b.id);
        finish();
        await saving;
        expect([a.name, a.dirty, a.fileHandle?.name]).toEqual(['drawing', false, 'drawing.dadaki']);
        expect([b.name, b.dirty, b.fileHandle]).toEqual(['B', true, null]);
    });

    it('leaves edits made while the file was being written unsaved', async () => {
        const { dm, scene, files } = makeManager();
        const a = dm.create('A');
        scene.addRect(0, 0, 5, 5);
        vi.spyOn(FileIO, 'saveDadaki').mockImplementation(async () => {
            scene.addRect(9, 9, 5, 5);
            return { handle: null };
        });
        await files.saveActive();
        expect(a.dirty).toBe(true);
    });

    it('says so when the write fails, and stays dirty', async () => {
        const { dm, scene, files } = makeManager();
        const a = dm.create('A');
        scene.addRect(0, 0, 5, 5);
        vi.spyOn(FileIO, 'saveDadaki').mockRejectedValue(new Error('disk full'));
        await files.saveActive();
        expect(failures[0]).toContain('disk full');
        expect(a.dirty).toBe(true);
    });
});

describe('a stored document that cannot be read', () => {
    it('is never written over by the blank canvas shown in its place', async () => {
        const damaged = bytesOf(3).slice(0, -5);
        store('a', damaged, { handle: { name: 'a.dadaki' } });
        manifest = { open: ['a'], active: 'a' };
        const { dm, scene } = makeManager();
        const mutated = vi.fn();
        (dm as any).hostEvents = { mutated };
        await dm.restoreSession();
        expect(failures).toHaveLength(1);

        fakeTime();
        scene.addRect(0, 0, 5, 5);
        dm.rename('a', 'renamed');
        vi.advanceTimersByTime(3000);
        vi.useRealTimers();
        await settle();
        expect(docs.get('a').bytes).toEqual(damaged);
        expect(dm.active()!.fileHandle).toBeNull();
        expect(mutated).not.toHaveBeenCalled();
        // What was drawn meanwhile is kept, and comes back in its own tab.
        const scratch = [...docs.values()].find((d) => d.id !== 'a');
        expect(rectsIn(scratch.bytes)).toBe(1);
        expect(manifest.open).toContain(scratch.id);
    });
});

describe('ending a session', () => {
    it('autosaves during uninterrupted editing', () => {
        const { dm, scene } = makeManager();
        const a = dm.create('A');
        fakeTime();
        for (let i = 0; i < 12; i++) {
            scene.addRect(i, 0, 5, 5);
            vi.advanceTimersByTime(1500);
        }
        expect(docs.has(a.id)).toBe(true);
    });

    it.each(['pagehide', 'visibilitychange'])('stores a pending edit on %s', (type) => {
        const { dm, scene } = makeManager();
        const a = dm.create('A');
        scene.addRect(0, 0, 5, 5);
        if (type === 'pagehide') window.dispatchEvent(new Event(type));
        else {
            vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            document.dispatchEvent(new Event(type));
        }
        expect(rectsIn(docs.get(a.id).bytes)).toBe(1);
    });

    it('stores a pending edit and stops listening when disposed', () => {
        const { dm, scene } = makeManager();
        const a = dm.create('A');
        scene.addRect(0, 0, 5, 5);
        dm.dispose();
        expect(docs.has(a.id)).toBe(true);
        docs.clear();
        scene.addRect(0, 0, 5, 5);
        window.dispatchEvent(new Event('pagehide'));
        expect(docs.size).toBe(0);
    });
});

describe('restoring', () => {
    it('keeps the pre-tabs autosave until its replacement is stored', async () => {
        legacy = bytesOf(4);
        vi.mocked(PersistenceManager.saveDocument).mockRejectedValueOnce(new Error('full'));
        await makeManager().dm.restoreSession();
        await settle();
        expect(legacy).not.toBeNull();

        manifest = null;
        await makeManager().dm.restoreSession();
        await settle();
        expect(legacy).toBeNull();
        const again = makeManager();
        await again.dm.restoreSession();
        expect(again.scene.engine.get_root_nodes()).toHaveLength(4);
    });

    it('stores a restored backup without waiting for an edit', () => {
        const { dm } = makeManager();
        dm.create('A');
        fakeTime();
        dm.openBackup({ id: 'x', docId: 'x', name: 'D', bytes: bytesOf(2), createdAt: 1 });
        vi.advanceTimersByTime(3000);
        expect(rectsIn(docs.get(dm.active()!.id).bytes)).toBe(2);
    });

    it('remembers across a reload that a document was not saved to a file', async () => {
        const { dm, scene } = makeManager();
        const a = dm.create('A');
        scene.addRect(0, 0, 5, 5);
        dm.dispose();
        const next = makeManager();
        await next.dm.restoreSession();
        expect(next.dm.all().find((d) => d.id === a.id)!.dirty).toBe(true);
    });
});

describe('closing', () => {
    it('backs up a restored tab that was never viewed, and asks if it was unsaved', async () => {
        store('a', bytesOf(1));
        store('b', bytesOf(3), { unsaved: true });
        manifest = { open: ['a', 'b'], active: 'a' };
        const { dm } = makeManager();
        await dm.restoreSession();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        dm.close('b');
        expect(confirm).toHaveBeenCalledTimes(1);
        const saved = backups.filter((b) => b.docId === 'b');
        expect(saved).toHaveLength(1);
        expect(rectsIn(saved[0].bytes)).toBe(3);
    });

    it('does not let a pending autosave bring the document back', async () => {
        const { dm, scene } = makeManager();
        const a = dm.create('A');
        dm.create('B');
        dm.activate(a.id);
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        fakeTime();
        scene.addRect(0, 0, 5, 5);
        dm.close(a.id);
        vi.advanceTimersByTime(20_000);
        vi.useRealTimers();
        await settle();
        expect(docs.has(a.id)).toBe(false);
    });
});

describe('opening an SVG', () => {
    it('announces the document once its artwork is in, and clean', async () => {
        const { dm, scene } = makeManager(async () => {
            await settle();
            scene.addRect(0, 0, 5, 5);
        });
        const opened: number[] = [];
        (dm as any).hostEvents = {
            opened: (d: any) => opened.push(d.engine.get_root_nodes().length),
        };
        vi.spyOn(FileIO, 'pickFile').mockResolvedValue(pickedFile('x.svg', '<svg/>'));
        await dm.openFromPicker();
        expect(opened.at(-1)).toBe(1);
        expect(dm.active()!.dirty).toBe(false);
    });

    it('reports a malformed one and leaves no tab behind', async () => {
        const { dm } = makeManager(async () => {
            throw new Error('The file is not a valid SVG.');
        });
        dm.create('A');
        vi.spyOn(FileIO, 'pickFile').mockResolvedValue(pickedFile('x.svg', '<svg'));
        await dm.openFromPicker();
        expect(failures[0]).toContain('not a valid SVG');
        expect(dm.all().map((d) => d.name)).toEqual(['A']);
    });
});

describe('storage', () => {
    it('reports failing autosaves once', async () => {
        vi.mocked(PersistenceManager.saveDocument).mockRejectedValue(new Error('quota'));
        const { dm, scene } = makeManager();
        dm.create('A');
        for (let i = 0; i < 3; i++) {
            scene.addRect(0, 0, 5, 5);
            window.dispatchEvent(new Event('pagehide'));
            await settle();
        }
        expect(failures.filter((m) => m.includes('autosave'))).toHaveLength(1);
    });
});
