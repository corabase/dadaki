/**
 * PersistenceManager against a minimal IndexedDB: jsdom has none. Only what the
 * manager uses is modelled, but transactions commit (or abort) separately from
 * their requests, which is where running out of space shows up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersistenceManager } from './persistence';

let stores: Record<string, Map<string, any>>;
let opens: number;
let valueReads: number;
let failCommit: boolean;
let lastDb: any;

function request(run: () => unknown) {
    const req: any = {};
    queueMicrotask(() => {
        req.result = run();
        req.onsuccess?.();
    });
    return req;
}

function openDb() {
    const db: any = {
        close: vi.fn(),
        objectStoreNames: { contains: () => true },
        transaction: () => {
            const tx: any = { error: new Error('QuotaExceededError') };
            setTimeout(() => (failCommit ? tx.onabort?.() : tx.oncomplete?.()), 0);
            tx.objectStore = (name: string) => {
                stores[name] ??= new Map();
                const store = stores[name];
                return {
                    put: (v: any, k?: string) => request(() => store.set(k ?? v.id, v)),
                    delete: (k: string) => request(() => store.delete(k)),
                    getAll: () =>
                        request(() => {
                            valueReads++;
                            return [...store.values()];
                        }),
                    getAllKeys: (r: any) =>
                        request(() => [...store.keys()].filter((k) => k >= r.lo && k <= r.hi)),
                };
            };
            return tx;
        },
    };
    lastDb = db;
    return db;
}

beforeEach(() => {
    stores = {};
    opens = 0;
    valueReads = 0;
    failCommit = false;
    (PersistenceManager as any).connection = null;
    vi.stubGlobal('IDBKeyRange', { bound: (lo: string, hi: string) => ({ lo, hi }) });
    vi.stubGlobal('indexedDB', {
        open: () => {
            opens++;
            return request(openDb);
        },
    });
});
afterEach(() => {
    vi.unstubAllGlobals();
});

const doc = { id: 'a', name: 'a', bytes: new Uint8Array(1), handle: null, updatedAt: 1 };
const backup = (docId: string, at: number) => ({
    id: `${docId}:${at}:0`,
    docId,
    name: docId,
    bytes: new Uint8Array(1),
    createdAt: at,
});

describe('PersistenceManager storage', () => {
    it('fails a write whose transaction does not commit', async () => {
        failCommit = true;
        await expect(PersistenceManager.saveDocument(doc)).rejects.toThrow('Quota');
    });

    it('reuses one connection, and reopens after giving it up for an upgrade', async () => {
        await PersistenceManager.saveDocument(doc);
        await PersistenceManager.saveDocument(doc);
        expect(opens).toBe(1);
        lastDb.onversionchange();
        expect(lastDb.close).toHaveBeenCalled();
        await PersistenceManager.saveDocument(doc);
        expect(opens).toBe(2);
    });

    it('prunes the oldest snapshots of one document without reading any', async () => {
        await PersistenceManager.saveBackup(backup('ab', 1), 2);
        for (const at of [1, 2, 3]) await PersistenceManager.saveBackup(backup('a', at), 2);
        expect([...stores.backups.keys()].sort()).toEqual(['a:2:0', 'a:3:0', 'ab:1:0']);
        expect(valueReads).toBe(0);
    });
});
