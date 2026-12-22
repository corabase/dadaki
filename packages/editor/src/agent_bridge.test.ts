/**
 * The per-tab relay token behind pairing once.
 *
 * A paired agent's calls are routed to "the tab the person looked at last",
 * which only means something if every tab is its own session. Relay tokens used
 * to live in localStorage, shared by every tab, so two open documents drained
 * one queue and an agent's edits landed in whichever asked first. These pin
 * the replacement: one token per tab, kept across that tab's reloads, never
 * shared with a duplicated tab, and an inherited token adopted exactly once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    clearTabRelayToken,
    connectAgentBridge,
    readBridgeCredentials,
    saveBridgeCredentials,
    tabRelayToken,
} from './agent_bridge';

const HEX48 = /^[0-9a-f]{48}$/;

afterEach(() => {
    clearTabRelayToken();
    sessionStorage.clear();
});

describe('tabRelayToken', () => {
    it('mints a 192-bit token the first time', async () => {
        expect(await tabRelayToken()).toMatch(HEX48);
    });

    it('keeps the same token across reloads of the tab', async () => {
        const first = await tabRelayToken();
        // A reload: same sessionStorage, nothing else held in memory.
        clearTabRelayToken();
        sessionStorage.setItem('dadaki.agentRelayTab', first);
        expect(await tabRelayToken()).toBe(first);
    });

    it('adopts a token handed in, and keeps it', async () => {
        const handed = 'ab'.repeat(24);
        expect(await tabRelayToken(handed)).toBe(handed);
        expect(sessionStorage.getItem('dadaki.agentRelayTab')).toBe(handed);
        expect(await tabRelayToken()).toBe(handed);
    });

    it('replaces a stored value that is not a token', async () => {
        sessionStorage.setItem('dadaki.agentRelayTab', 'not-a-token');
        const token = await tabRelayToken();
        expect(token).toMatch(HEX48);
        expect(token).not.toBe('not-a-token');
    });

    it('does not share a token with a duplicated tab', async () => {
        // The original tab holds `inherited` and answers for it, as a live tab
        // does; the duplicate starts with a copy of its sessionStorage.
        const inherited = 'cd'.repeat(24);
        const original = new BroadcastChannel('dadaki.agentRelayTab');
        original.onmessage = (e) => {
            if (e.data?.type === 'who' && e.data.token === inherited) {
                original.postMessage({ type: 'mine', token: inherited });
            }
        };
        try {
            sessionStorage.setItem('dadaki.agentRelayTab', inherited);
            const mine = await tabRelayToken();
            expect(mine).toMatch(HEX48);
            expect(mine).not.toBe(inherited);
            expect(sessionStorage.getItem('dadaki.agentRelayTab')).toBe(mine);
        } finally {
            original.close();
        }
    });

    it('answers for its own token, so a later duplicate moves off it', async () => {
        const mine = await tabRelayToken();
        const asker = new BroadcastChannel('dadaki.agentRelayTab');
        try {
            const heard = await new Promise<boolean>((resolve) => {
                const timer = setTimeout(() => resolve(false), 500);
                asker.onmessage = (e) => {
                    if (e.data?.type === 'mine' && e.data.token === mine) {
                        clearTimeout(timer);
                        resolve(true);
                    }
                };
                asker.postMessage({ type: 'who', token: mine });
            });
            expect(heard).toBe(true);
        } finally {
            asker.close();
        }
    });
});

describe('connectAgentBridge', () => {
    const token = 'ab'.repeat(24);
    afterEach(() => {
        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it.each([
        ['keeps credentials when another editor is attached', 4409, true],
        ['discards credentials the server rejects', 4401, false],
    ])('%s', (_what, code, kept) => {
        const sockets: any[] = [];
        vi.stubGlobal(
            'WebSocket',
            class {
                constructor() {
                    sockets.push(this);
                }
            },
        );
        const creds = { kind: 'local', port: 7331, token } as const;
        saveBridgeCredentials(creds);
        connectAgentBridge({} as never, creds);
        sockets[0].onclose({ code });
        expect(readBridgeCredentials() !== null).toBe(kept);
    });

    it('does not run a call that arrives after disconnecting', async () => {
        let answer: (res: unknown) => void = () => {};
        vi.stubGlobal('fetch', () => new Promise((resolve) => (answer = resolve)));
        const clear = vi.fn();
        const bridge = connectAgentBridge({ clear } as never, { kind: 'relay', token });
        bridge.disconnect();
        answer({ ok: true, json: async () => ({ call: { id: '1', method: 'clear', args: [] } }) });
        await new Promise((r) => setTimeout(r, 10));
        expect(clear).not.toHaveBeenCalled();
    });
});
