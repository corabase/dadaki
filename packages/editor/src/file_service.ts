/**
 * FileService — orchestrates save/open/new against the active Document.
 *
 * Sits between the raw stateless FileIO and the app: it owns the "which file
 * are we editing" bookkeeping (handle, name, dirty) and refreshes the chrome
 * (title, breadcrumb, tab strip) after each operation. FileIO stays pure; this
 * layer carries the state.
 */

import { logAppEvent } from './analytics';
import type { Document } from './document';
import { FileIO } from './file_io';
import { reportLoadFailure } from './load_status';
import type { UIEngine } from './ui';
import type { WasmScene } from './wasm_scene';

export class FileService {
    constructor(
        private scene: WasmScene,
        private ui: UIEngine,
        /** The document being edited. Reassigned by the DocumentManager (Phase B). */
        public activeDoc: Document,
        /** Refresh breadcrumb / tab strip after title update. */
        private onChrome: () => void = () => {},
    ) {}

    /** Save in place if we have a handle, else Save As. */
    async saveActive(): Promise<void> {
        // The document being saved is the one that was active when the user asked.
        // They can switch tabs while the fonts, the picker or the write are
        // pending, and `activeDoc` follows them.
        const doc = this.activeDoc;
        const engine = this.scene.engine;
        if (!engine) return;
        const savedAt = doc.changeCounter;

        try {
            // A handle restored from a previous session needs its write permission
            // re-granted before we can save in place; fall back to Save As if denied.
            let handle = doc.fileHandle;
            if (handle && !(await ensureWritePermission(handle))) {
                handle = null;
            }

            const res = await FileIO.saveDadaki(engine, handle, this.suggestedName(doc));
            if (!res) return; // user aborted — keep dirty state
            this.finishSave(doc, res.handle, savedAt);
        } catch (e) {
            this.reportSaveFailure(doc, e);
            return;
        }
        logAppEvent('document_saved', { format: 'dadaki', type: 'save' });
    }

    async saveActiveAs(): Promise<void> {
        const doc = this.activeDoc; // see saveActive
        const engine = this.scene.engine;
        if (!engine) return;
        const savedAt = doc.changeCounter;
        try {
            const res = await FileIO.saveDadakiAs(engine, this.suggestedName(doc));
            if (!res) return;
            this.finishSave(doc, res.handle, savedAt);
        } catch (e) {
            this.reportSaveFailure(doc, e);
            return;
        }
        logAppEvent('document_saved', { format: 'dadaki', type: 'saveAs' });
    }

    /** Open a file, replacing the active document's content (Phase A semantics). */
    async openIntoActive(): Promise<void> {
        const doc = this.activeDoc;
        const engine = this.scene.engine;
        if (!engine) return;
        if (!this.confirmDiscardIfDirty()) return;

        const res = await FileIO.openFile(engine, (svg) => this.ui.parseSVG(svg));
        if (!res) return;

        if (this.scene.engine === engine) this.scene.invalidateCache();
        doc.fileHandle = res.handle;
        doc.name = stripExt(res.name);
        doc.markSaved();
        this.ui.updateLayerList();
        this.ui.syncWithSelection();
        this.refreshChrome();
    }

    /** Update document.title and downstream chrome. */
    refreshChrome(): void {
        const doc = this.activeDoc;
        document.title = `${doc.dirty ? '● ' : ''}${doc.name} — Dadaki vector editor`;
        this.onChrome();
    }

    // ─── Helpers ────────────────────────────────────────────────────────────

    /** Bookkeeping once `doc`, as it stood at `savedAt`, is on disk. */
    private finishSave(doc: Document, handle: FileSystemFileHandle | null, savedAt: number): void {
        if (handle) {
            doc.fileHandle = handle;
            doc.name = stripExt(handle.name);
        }
        doc.markSaved(savedAt);
        doc.autosave?.snapshotNow(); // checkpoint the saved state
        doc.autosave?.trigger(); // the stored copy records the handle and "saved"
        this.refreshChrome();
    }

    /** The document stays dirty, but a write that failed in silence looks saved. */
    private reportSaveFailure(doc: Document, e: unknown): void {
        console.error('[file_service] save failed:', e);
        reportLoadFailure(
            `“${doc.name}” could not be saved.\n\n(${(e as Error)?.message ?? e})\n\n` +
                'Your changes are still open here. Try Save As to choose another location.',
        );
    }

    private confirmDiscardIfDirty(): boolean {
        if (!this.activeDoc.dirty) return true;
        return window.confirm(`"${this.activeDoc.name}" has unsaved changes. Discard them?`);
    }

    private suggestedName(doc: Document): string {
        const n = doc.name || 'untitled';
        return n.endsWith('.dadaki') ? n : `${n}.dadaki`;
    }
}

function stripExt(name: string): string {
    return name.replace(/\.(dadaki|svg)$/i, '');
}

/** Ensure readwrite permission on a (possibly restored) handle. */
async function ensureWritePermission(handle: FileSystemFileHandle): Promise<boolean> {
    const h = handle as any;
    if (!h.queryPermission) return true; // older impl — assume granted
    const opts = { mode: 'readwrite' as const };
    if ((await h.queryPermission(opts)) === 'granted') return true;
    return (await h.requestPermission(opts)) === 'granted';
}
