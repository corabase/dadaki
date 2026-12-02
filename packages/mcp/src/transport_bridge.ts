/**
 * Bridge transport — the agent drives the editor tab the USER already has open.
 *
 * Here the MCP server owns no browser. It listens on loopback, and a live
 * editor page connects to it; calls then travel page-ward over that socket.
 * The human watches the work happen in their own window and can take over at
 * any point, because the agent's edits are ordinary edits (one undo step each,
 * same history, same autosave).
 *
 * Security. The socket is a remote-control channel into a document, so:
 *   - it binds 127.0.0.1 only, never a routable interface;
 *   - every connection must present a token, generated per run;
 *   - only ONE editor may be attached at a time, so a call can never be
 *     ambiguous about which document it landed in.
 * The token is compared with a timing-safe equality check, and the page is
 * given the token by the human (via the connect URL), never by discovery — a
 * random page cannot find its way in by guessing the port.
 *
 * SEVERAL SERVERS, ONE TAB. Every agent session starts its own server, and
 * they all want the fixed port. The second one used to fall back to a random
 * port and print a new URL, so the tab had to be re-attached — the bridge's
 * version of "give me a code again". Now a server that finds the port taken
 * joins the one holding it as a PEER (`?role=agent`, same token): its calls are
 * run by the holder against the one attached tab. When the holder exits, a
 * peer takes the port over and the tab, which reconnects with backoff, comes
 * back to it on its own.
 */

import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { AgentCallError, type EditorTransport, type InvokeResult, unwrap } from './transport.ts';

export interface BridgeTransportOptions {
    /** Loopback port to listen on. 0 picks a free one. */
    port?: number;
    /** Shared secret an editor must present to attach. */
    token: string;
    /** How long a tool call may wait for the page to answer. */
    callTimeoutMs?: number;
    /** How long `call` waits for an editor to attach before giving up. */
    attachTimeoutMs?: number;
}

/** The connection to the server holding the port, while we are its peer. */
interface Peer {
    ws: WebSocket;
    pending: Map<number, Pending>;
}

interface Pending {
    resolve: (value: InvokeResult) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
}

/** Constant-time token comparison; plain `===` leaks length and prefix timing. */
function tokensMatch(a: string, b: string): boolean {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
}

export class BridgeTransport implements EditorTransport {
    readonly mode = 'bridge';
    private wss: WebSocketServer | null = null;
    private socket: WebSocket | null = null;
    private starting: Promise<void> | null = null;
    private nextId = 1;
    private readonly pending = new Map<number, Pending>();
    private readonly opts: BridgeTransportOptions;
    /** Resolves when an editor attaches; replaced after each disconnect. */
    private attached!: Promise<void>;
    /** Has an editor ever held this bridge? Decides how patient `call` is. */
    private seenEditor = false;
    private markAttached!: () => void;
    /** How to attach a tab — known only once the port is, so set after listen(). */
    attachHint: string | undefined;
    /** Set while another server holds the port and runs our calls. */
    private peer: Peer | null = null;
    private closing = false;

    constructor(opts: BridgeTransportOptions) {
        this.opts = opts;
        this.resetAttached();
    }

    private resetAttached() {
        this.attached = new Promise<void>((resolve) => {
            this.markAttached = resolve;
        });
    }

    /** The port actually bound; only meaningful once `listen()` has resolved. */
    get port(): number {
        if (this.peer) return this.opts.port ?? 0;
        const addr = this.wss?.address() as AddressInfo | undefined;
        return addr?.port ?? 0;
    }

    /** Is another server holding the port and running our calls for us? */
    get isPeer(): boolean {
        return this.peer !== null;
    }

    /** Start listening. Resolves as soon as the port is bound, NOT when an
     *  editor attaches — the server must be reachable before we can be told
     *  which URL to open. */
    async listen(): Promise<number> {
        if (!this.starting) this.starting = this.start();
        await this.starting;
        return this.port;
    }

    /** Bind `port`, resolving false if it is already taken. */
    private async bind(port: number): Promise<boolean> {
        const wss = new WebSocketServer({ host: '127.0.0.1', port });
        const ok = await new Promise<boolean>((resolve, reject) => {
            wss.once('listening', () => resolve(true));
            wss.once('error', (err: NodeJS.ErrnoException) => {
                if (err.code === 'EADDRINUSE') resolve(false);
                else reject(err);
            });
        });
        if (ok) this.wss = wss;
        return ok;
    }

    /**
     * Join the server already holding `port` as a peer. Resolves false when it
     * will not have us — a different token, or a version that predates peers
     * (it takes our socket for an editor and sends us a call, or refuses it as
     * a second editor) — so the caller can fall back to a port of its own.
     */
    private join(port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const ws = new WebSocket(
                `ws://127.0.0.1:${port}/?role=agent&token=${encodeURIComponent(this.opts.token)}`,
            );
            let settled = false;
            const settle = (ok: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (!ok) ws.terminate();
                resolve(ok);
            };
            const timer = setTimeout(() => settle(false), 2_000);
            // `on`, not `once`: an 'error' with no listener throws, and this
            // socket lives on after the handshake; 'close' follows and is
            // what hands the port over.
            ws.on('error', () => settle(false));
            ws.once('close', () => settle(false));
            ws.on('message', (raw) => {
                let msg: { id?: number; method?: string; hub?: string } & InvokeResult;
                try {
                    msg = JSON.parse(String(raw));
                } catch {
                    return;
                }
                if (!settled) {
                    // The holder's first word decides it: a peer-aware server
                    // greets; an older one thinks we are an editor.
                    if (msg.hub === 'welcome') {
                        const peer: Peer = { ws, pending: new Map() };
                        this.peer = peer;
                        ws.removeAllListeners('close');
                        ws.on('close', () => this.lostHolder(peer));
                        settle(true);
                    } else settle(false);
                    return;
                }
                if (typeof msg.id !== 'number') return;
                const p = this.peer?.pending.get(msg.id);
                if (!p) return;
                this.peer?.pending.delete(msg.id);
                clearTimeout(p.timer);
                p.resolve(msg);
            });
        });
    }

    /**
     * The server we were a peer of has gone. Take the port, so the tab comes
     * back to us; if someone else got there first, join them instead.
     */
    private async lostHolder(peer: Peer) {
        if (this.peer !== peer) return;
        this.peer = null;
        for (const [, p] of peer.pending) {
            clearTimeout(p.timer);
            p.reject(new AgentCallError('the bridge holding the port exited mid-call; retry'));
        }
        peer.pending.clear();
        if (this.closing) return;
        this.starting = (async () => {
            const port = this.opts.port ?? 0;
            for (let attempt = 0; attempt < 5 && !this.closing; attempt++) {
                if (await this.bind(port)) {
                    this.serve();
                    console.error(`[dadaki-mcp] took over the bridge on 127.0.0.1:${port}`);
                    return;
                }
                if (await this.join(port)) return;
                await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
            }
            throw new Error(
                `[dadaki-mcp] lost the bridge on port ${port} and could not get it back`,
            );
        })();
        await this.starting.catch((err) => {
            console.error((err as Error).message);
            // Let the next call try from scratch rather than replaying this
            // failure forever.
            this.starting = null;
        });
    }

    private async start(): Promise<void> {
        const preferred = this.opts.port ?? 0;
        if (await this.bind(preferred)) return this.serve();
        // Someone holds the fixed port — usually this same server, started by
        // another agent session. Share it rather than splitting the tab off.
        if (preferred !== 0 && (await this.join(preferred))) {
            console.error(
                `[dadaki-mcp] another dadaki-mcp holds 127.0.0.1:${preferred}; sharing its tab.`,
            );
            return;
        }
        // The fixed default keeps the connect URL stable across restarts, but
        // a stranger on the port must not take the whole process down. Fall
        // back to an ephemeral port; the caller builds the URL from the port
        // we actually bound.
        console.error(
            `[dadaki-mcp] port ${preferred} is in use by something that is not a compatible ` +
                'dadaki-mcp. Falling back to a free port; the connect URL below is the one ' +
                'to use, and an already-attached tab will need re-attaching.',
        );
        if (!(await this.bind(0))) throw new Error('[dadaki-mcp] could not bind a port');
        this.serve();
    }

    /** Run calls a peer server sends us against our attached tab. */
    private servePeer(ws: WebSocket) {
        // An unhandled 'error' on a ws socket throws, and a peer vanishing is
        // routine (its session ended); it must never take this server down.
        ws.on('error', () => {});
        ws.send(JSON.stringify({ hub: 'welcome' }));
        ws.on('message', async (raw) => {
            let msg: { id?: number; method?: string; args?: unknown[] };
            try {
                msg = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (typeof msg.id !== 'number' || !msg.method) return;
            let reply: InvokeResult;
            try {
                reply = { ok: true, value: (await this.call(msg.method, msg.args ?? [])) ?? null };
            } catch (err) {
                reply = { ok: false, error: (err as Error).message };
            }
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ id: msg.id, ...reply }));
        });
    }

    private serve() {
        const wss = this.wss;
        if (!wss) throw new Error('[dadaki-mcp] bridge failed to start');

        wss.on('connection', (ws, req) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            const token = url.searchParams.get('token') ?? '';
            if (!tokensMatch(token, this.opts.token)) {
                ws.close(4401, 'bad token');
                return;
            }
            if (url.searchParams.get('role') === 'agent') {
                this.servePeer(ws);
                return;
            }
            // One editor at a time: a second attachment would make it
            // ambiguous which document a call edited.
            if (this.socket && this.socket.readyState === this.socket.OPEN) {
                ws.close(4409, 'another editor is already attached');
                return;
            }

            this.socket = ws;
            this.seenEditor = true;
            this.markAttached();
            console.error('[dadaki-mcp] editor attached');

            ws.on('message', (raw) => {
                let msg: { id?: number } & InvokeResult;
                try {
                    msg = JSON.parse(String(raw));
                } catch {
                    return;
                }
                if (typeof msg.id !== 'number') return;
                const p = this.pending.get(msg.id);
                if (!p) return;
                this.pending.delete(msg.id);
                clearTimeout(p.timer);
                p.resolve(msg);
            });

            const drop = (why: string) => {
                if (this.socket !== ws) return;
                this.socket = null;
                this.resetAttached();
                console.error(`[dadaki-mcp] editor detached (${why})`);
                // Fail anything still in flight rather than hanging the agent.
                for (const [id, p] of this.pending) {
                    clearTimeout(p.timer);
                    p.reject(new AgentCallError(`editor disconnected before answering (${why})`));
                    this.pending.delete(id);
                }
            };
            ws.on('close', () => drop('closed'));
            ws.on('error', () => drop('error'));
        });
    }

    async call<T = unknown>(method: string, args: unknown[] = []): Promise<T> {
        await this.listen();
        if (this.peer) return this.callViaHolder<T>(this.peer, method, args);
        if (!this.socket || this.socket.readyState !== this.socket.OPEN) {
            // Fail FAST when no editor has ever attached: the agent's next move
            // is to tell the human to open the connect URL, and it cannot say
            // that while blocked. Waiting two minutes only meant the MCP
            // client's own timeout fired first, so the agent got "Request timed
            // out" instead of the instructions. Once a tab HAS attached, a drop
            // is usually a reload — wait long enough for it to come back.
            const wait = this.opts.attachTimeoutMs ?? (this.seenEditor ? 45_000 : 4_000);
            const timedOut = Symbol('timeout');
            // Hold the handle so the loser can be cancelled: without this, a
            // burst of calls issued right after attaching each leaves a live
            // two-minute timer (and its closure) pending on the event loop.
            let timer: NodeJS.Timeout | undefined;
            const race = await Promise.race([
                this.attached,
                new Promise((r) => {
                    timer = setTimeout(() => r(timedOut), wait);
                }),
            ]).finally(() => clearTimeout(timer));
            if (race === timedOut) {
                throw new AgentCallError(
                    this.attachHint ??
                        'no editor is attached. Open the editor with the bridge URL printed at ' +
                            'startup, then retry.',
                );
            }
        }
        const ws = this.socket;
        if (!ws) throw new AgentCallError('no editor is attached');

        const id = this.nextId++;
        const result = await new Promise<InvokeResult>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new AgentCallError(`editor did not answer ${method} in time`));
            }, this.opts.callTimeoutMs ?? 30_000);
            this.pending.set(id, { resolve, reject, timer });
            ws.send(JSON.stringify({ id, method, args }));
        });
        return unwrap<T>(result);
    }

    /** A peer's call: the holder runs it, including its wait for a tab. */
    private async callViaHolder<T>(peer: Peer, method: string, args: unknown[]): Promise<T> {
        const id = this.nextId++;
        const result = await new Promise<InvokeResult>((resolve, reject) => {
            // The holder may itself wait up to 45s for a reloading tab, then
            // up to the call timeout: allow for both.
            const timer = setTimeout(
                () => {
                    peer.pending.delete(id);
                    reject(new AgentCallError(`editor did not answer ${method} in time`));
                },
                (this.opts.callTimeoutMs ?? 30_000) + 50_000,
            );
            peer.pending.set(id, { resolve, reject, timer });
            peer.ws.send(JSON.stringify({ id, method, args }));
        });
        return unwrap<T>(result);
    }

    async close(): Promise<void> {
        this.closing = true;
        if (this.peer) {
            for (const [, p] of this.peer.pending) clearTimeout(p.timer);
            this.peer.ws.close();
            this.peer = null;
        }
        for (const [, p] of this.pending) clearTimeout(p.timer);
        this.pending.clear();
        this.socket?.close();
        await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
        this.wss = null;
        this.socket = null;
        this.starting = null;
    }
}
