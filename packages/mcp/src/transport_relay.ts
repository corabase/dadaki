/**
 * Relay transport — drives an editor tab in a HOSTED app.
 *
 * The local bridge has the browser dial `ws://127.0.0.1`. That is impossible
 * from a public origin: Chrome's Local Network Access checks refuse the
 * connection outright (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS), so a
 * deployed editor cannot reach a server on someone's laptop no matter how the
 * socket is framed. Both sides therefore connect OUTWARD to the app's backend,
 * which pairs them (cloud/backend/functions/agent-bridge.ts).
 *
 * This side is deliberately the simpler half: one POST per call, held open by
 * the relay until the editor answers. No socket to keep alive, no reconnect
 * logic, and it works through any proxy that passes ordinary HTTP.
 *
 * PAIR ONCE. Redeeming a code while the person is signed in returns an AGENT
 * KEY bound to their account, which the caller saves on this machine. Every
 * later process starts with it and never names a tab: the relay sends each
 * call to that account's most recently focused document, or to the one the
 * agent picked with `use_document`. MCP clients restart servers constantly, so
 * anything less meant a code per session. Without a key (signed-out pairing,
 * or an older backend) the transport falls back to the per-tab token.
 */

import { AgentCallError, type EditorTransport, unwrap } from './transport.ts';

/** What a pairing hands back for the caller to persist. */
export interface PairedAgentKey {
    agentKey: string;
    agentId?: string;
    label?: string;
    pairedAt?: string;
}

/** One open document, as the relay describes it. Never carries a token. */
export interface OpenDocument {
    id: string;
    docId: string | null;
    title: string | null;
    focusedAt: string | null;
    mostRecent: boolean;
}

export interface RelayTransportOptions {
    /** Base URL of the hosted app, e.g. https://dadaki.com */
    origin: string;
    /** Per-tab token, for pairings made signed out (and older backends). */
    token: string;
    /** The account key from an earlier pairing, if this machine has one. */
    agentKey?: string;
    /** Persist a key from a fresh pairing. */
    onPaired?: (agent: PairedAgentKey) => void;
    /** Forget a key the relay has refused. */
    onRevoked?: () => void;
    /** How long to wait for a single call. Slightly under the relay's own. */
    callTimeoutMs?: number;
    /** How long `call` waits for an editor to attach before giving up. */
    attachTimeoutMs?: number;
}

/** What a claim produced: always the tab token, and a key when signed in. */
export interface ClaimResult {
    token: string;
    remembered: boolean;
}

/** Thrown, with the message an agent should act on, by every relay failure. */
export class RelayError extends AgentCallError {
    // Not a parameter property: the server also runs under Node's type
    // stripping, which refuses them.
    readonly code: 'not_paired' | 'revoked' | 'no_document' | 'session_gone' | 'other';
    constructor(message: string, code: RelayError['code']) {
        super(message);
        this.code = code;
    }
}

export class RelayTransport implements EditorTransport {
    readonly mode = 'relay';
    private opts: RelayTransportOptions;
    private readonly base: string;
    private readonly site: string;
    private agentKey: string | undefined;
    /** The document the agent picked, or undefined to follow focus. */
    private pinned: { id: string; title: string | null } | undefined;
    /** Has an editor ever answered? Decides how patient `call` is. */
    private seenEditor = false;

    constructor(opts: RelayTransportOptions) {
        this.opts = opts;
        this.agentKey = opts.agentKey;
        this.site = opts.origin.replace(/\/+$/, '');
        // /api/functions/… because the relay ships as a Corabase custom function
        // — the only backend code the managed runtime's bundle carries.
        this.base = `${this.site}/api/functions/agent-bridge`;
    }

    /** The per-tab token currently in use, so a caller can persist it. */
    get token(): string {
        return this.opts.token;
    }

    /** Does this machine hold an account key for this deployment? */
    get paired(): boolean {
        return this.agentKey !== undefined;
    }

    /** The document calls are pinned to, if the agent picked one. */
    get pinnedDocument(): { id: string; title: string | null } | undefined {
        return this.pinned;
    }

    private notPaired(): RelayError {
        return new RelayError(
            'this agent is not paired with Dadaki yet. It is a one-time step: ask the person ' +
                `you are working with to open a document at ${this.site} (signed in), click ` +
                '"Connect agent" in the header, and read you the 8-character code — then call ' +
                '`connect` with it. After that this machine stays paired, and later sessions ' +
                'connect by themselves with no code.',
            'not_paired',
        );
    }

    private revoked(): RelayError {
        return new RelayError(
            "this agent's pairing was revoked in Dadaki, so it can no longer edit. If the person " +
                'wants it back, they can pair it again: "Connect agent" in the editor header, ' +
                'then call `connect` with the code they read you.',
            'revoked',
        );
    }

    private noDocument(): RelayError {
        return new RelayError(
            `no Dadaki document is open. Ask the person to open one at ${this.site}, signed in to ` +
                'the account this agent is paired with, then retry. No code is needed: the agent ' +
                'attaches to whatever document they have open.',
            'no_document',
        );
    }

    private async post(path: string, body: unknown, timeoutMs: number): Promise<Response> {
        try {
            return await fetch(`${this.base}/${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (err) {
            throw new AgentCallError(
                `could not reach the relay at ${this.base} (${(err as Error).message})`,
            );
        }
    }

    /** The relay refused our key: forget it here and on disk. */
    private dropKey(): never {
        this.agentKey = undefined;
        this.pinned = undefined;
        this.opts.onRevoked?.();
        throw this.revoked();
    }

    /**
     * Redeem a pairing code shown by the editor's "Connect agent" button.
     *
     * Signed in, the relay answers with an account key as well as the tab
     * token, and that key is what makes this the last code: it is handed to
     * `onPaired` to be saved. Signed out there is no account to remember the
     * trust in, so only the tab token comes back, as before.
     */
    async claim(code: string, label?: string): Promise<ClaimResult> {
        const cleaned = code.toUpperCase().replace(/[^0-9A-Z]/g, '');
        const res = await this.post('claim', { code: cleaned, label }, 10_000);
        if (res.status === 404) {
            throw new AgentCallError(
                'that code is not valid (it may have expired, or already been used). Ask for a ' +
                    'fresh one from "Connect agent" in the editor.',
            );
        }
        if (res.status === 429) {
            throw new AgentCallError('too many attempts — wait a minute and try again.');
        }
        if (!res.ok) throw new AgentCallError(`relay returned ${res.status} for claim`);
        const body = (await res.json()) as { token?: string; agentKey?: string; agentId?: string };
        if (!body.token) throw new AgentCallError('relay returned no token for that code');
        this.opts = { ...this.opts, token: body.token };
        this.pinned = undefined;

        if (body.agentKey) {
            const previous = this.agentKey;
            this.agentKey = body.agentKey;
            this.opts.onPaired?.({
                agentKey: body.agentKey,
                agentId: body.agentId,
                label,
                pairedAt: new Date().toISOString(),
            });
            // Pairing again replaces this machine's key; the old one should not
            // linger on the account as a second agent nobody holds.
            if (previous && previous !== body.agentKey) {
                await this.post('unpair', { agentKey: previous }, 5_000).catch(() => {});
            }
            return { token: body.token, remembered: true };
        }
        return { token: body.token, remembered: false };
    }

    /** The documents this agent can work on. Needs a pairing. */
    async documents(): Promise<OpenDocument[]> {
        if (!this.agentKey) throw this.notPaired();
        const res = await this.post('documents', { agentKey: this.agentKey }, 10_000);
        if (res.status === 401) this.dropKey();
        if (res.status === 404) {
            throw new AgentCallError(
                `the relay at ${this.site} does not support listing documents (it predates pairing ` +
                    'once). Tools still act on the most recently paired tab.',
            );
        }
        if (!res.ok) throw new AgentCallError(`relay returned ${res.status} for documents`);
        return ((await res.json()) as { documents?: OpenDocument[] }).documents ?? [];
    }

    /**
     * Send every later call to one document, or back to following focus.
     *
     * Checked against the live list now, so a typo fails here rather than as a
     * confusing error on the next drawing call.
     */
    async pin(id: string | undefined): Promise<OpenDocument | undefined> {
        if (id === undefined) {
            this.pinned = undefined;
            return undefined;
        }
        const docs = await this.documents();
        const found = docs.find((d) => d.id === id);
        if (!found) {
            throw new AgentCallError(
                `no open document has id "${id}". Call list_documents for the current ids.`,
            );
        }
        this.pinned = { id: found.id, title: found.title };
        return found;
    }

    /** Is there an editor to drive right now? */
    async attached(): Promise<boolean> {
        try {
            if (this.agentKey) return (await this.documents()).length > 0;
            const res = await fetch(
                `${this.base}/status?token=${encodeURIComponent(this.opts.token)}`,
                { signal: AbortSignal.timeout(8_000) },
            );
            if (!res.ok) return false;
            return Boolean(((await res.json()) as { attached?: boolean })?.attached);
        } catch (err) {
            // A revoked key is an answer, not an outage: let it through so the
            // agent hears "revoked" rather than "not paired".
            if (err instanceof RelayError && err.code === 'revoked') throw err;
            return false;
        }
    }

    /**
     * Wait a little for an editor to appear. A drawing session often starts
     * before the person has opened the tab, or while one is reloading, so
     * failing at once would make the tool look broken rather than early.
     *
     * Short when nothing has ever answered: the agent's next move is to ask the
     * person for something, and it cannot while blocked here — waiting long
     * only let the MCP client's own timeout fire first. Longer once a tab HAS
     * answered, because then a drop is almost always a reload — and shorter
     * for a paired agent than a per-tab one, because a reloaded tab keeps its
     * session and is routable again within seconds.
     */
    private async waitForEditor(): Promise<boolean> {
        const patient = this.agentKey ? 15_000 : 45_000;
        const deadline =
            Date.now() + (this.opts.attachTimeoutMs ?? (this.seenEditor ? patient : 4_000));
        for (;;) {
            if (await this.attached()) return true;
            if (Date.now() > deadline) return false;
            await new Promise((r) => setTimeout(r, 1_000));
        }
    }

    private callBody(method: string, args: unknown[]) {
        return this.agentKey
            ? { agentKey: this.agentKey, session: this.pinned?.id, method, args }
            : { token: this.opts.token, method, args };
    }

    async call<T = unknown>(method: string, args: unknown[] = []): Promise<T> {
        const timeout = this.opts.callTimeoutMs ?? 55_000;
        // Just make the call. The relay answers 409 at once when there is no
        // editor, so the call already carries that answer — asking first would
        // double the round-trips, and they are the whole cost of a drawing loop.
        let res = await this.post('call', this.callBody(method, args), timeout);

        if (res.status === 401 && this.agentKey) this.dropKey();
        if (res.status === 409) {
            const why = (await res.json().catch(() => ({}))) as {
                code?: string;
                documents?: OpenDocument[];
            };
            if (why.code === 'session_gone') {
                const gone = this.pinned;
                this.pinned = undefined;
                const others = (why.documents ?? [])
                    .map((d) => `"${d.title ?? 'Untitled'}" (${d.id})`)
                    .join(', ');
                throw new RelayError(
                    `the document you picked${gone?.title ? ` ("${gone.title}")` : ''} is no longer ` +
                        'open, so nothing was changed. ' +
                        (others
                            ? `Open now: ${others}. Pick one with use_document, or call any tool ` +
                              'to follow the most recently focused one.'
                            : 'No other document is open.'),
                    'session_gone',
                );
            }
            // Nothing attached at this instant. Worth a short wait: the person
            // may still be opening the tab, or reloading one.
            if (!(await this.waitForEditor())) {
                throw this.agentKey ? this.noDocument() : this.notPaired();
            }
            res = await this.post('call', this.callBody(method, args), timeout);
            if (res.status === 401 && this.agentKey) this.dropKey();
        }

        if (res.status === 409) throw this.agentKey ? this.noDocument() : this.notPaired();
        if (!res.ok) throw new AgentCallError(`relay returned ${res.status} for ${method}`);
        // An answered call is proof of an editor, so a later drop is a reload
        // to be waited out rather than a session that never existed.
        this.seenEditor = true;
        return unwrap<T>((await res.json()) as { ok: boolean; value?: unknown; error?: string });
    }

    async close(): Promise<void> {
        // Nothing to tear down: every call is a self-contained request, which is
        // most of the reason this transport is the simple one.
    }
}
