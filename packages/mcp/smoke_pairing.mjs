// End-to-end check of pairing ONCE, as a real MCP client sees it, against a
// real backend and a real signed-in editor tab:
//
//   1. a server process redeems the code from "Connect agent" and draws;
//   2. a SECOND, brand-new process — what the next agent session starts —
//      draws too, without `connect` and without a code;
//   3. the code cannot be reused.
//
//   node packages/mcp/smoke_pairing.mjs <CODE> [backend-origin]
//
// Sign in, open a document, click "Connect agent", and pass the code it shows.
// Pairing keys go to a throwaway DADAKI_MCP_HOME, never to ~/.dadaki, so this
// does not disturb a pairing you actually use; the test agent it creates shows
// up in the editor's agent menu, where you can revoke it.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const CODE = process.argv[2];
const BACKEND = process.argv[3] ?? 'http://localhost:3001';
const SERVER = fileURLToPath(new URL('./src/index.ts', import.meta.url));
const HOME = mkdtempSync(join(tmpdir(), 'dadaki-pairing-e2e-'));
if (!CODE) {
    console.error('usage: node smoke_pairing.mjs <CODE> [backend-origin]');
    process.exit(2);
}

let fail = 0;
const check = (label, ok, detail) =>
    ok ? console.log(`  ok  ${label}`) : (fail++, console.error(`FAIL  ${label}`, detail ?? ''));

/** A fresh server process, as an MCP client would start one. */
async function session(name) {
    const client = new Client({ name, version: '1' });
    const env = { ...process.env, DADAKI_MCP_HOME: HOME };
    await client.connect(
        new StdioClientTransport({
            command: process.execPath,
            env,
            // Deliberately NO --token: the code, then the saved key, is all it gets.
            args: ['--experimental-strip-types', SERVER, '--mode', 'relay', '--url', BACKEND],
        }),
    );
    const call = async (tool, args = {}) => {
        const r = await client.callTool({ name: tool, arguments: args });
        const text = r.content?.[0]?.text ?? '';
        if (r.isError) throw new Error(text);
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    };
    return { client, call };
}

const first = await session('pairing-e2e');
try {
    let early = null;
    try {
        await first.call('describe_scene');
    } catch (e) {
        early = e.message;
    }
    check(
        'before pairing it refuses, and calls pairing a one-time step',
        !!early && /not paired/i.test(early) && /one-time/i.test(early),
        early,
    );

    const connected = await first.call('connect', { code: CODE });
    check('connect redeems the code', connected?.connected === true, connected);
    check(
        'and the pairing is remembered (you are signed in)',
        connected?.remembered === true,
        connected,
    );
    const saved = JSON.parse(readFileSync(join(HOME, 'credentials.json'), 'utf8'));
    check(
        'the key is saved for this backend',
        /^dak_/.test(Object.values(saved.relay ?? {})[0]?.agentKey ?? ''),
        saved,
    );

    const rect = await first.call('create_rect', {
        x: 120,
        y: 120,
        width: 260,
        height: 180,
        style: { fill: '#00a2ff' },
    });
    check('a draw lands in the paired document', typeof rect?.id === 'number', rect);

    let reuse = null;
    try {
        await first.call('connect', { code: CODE });
    } catch (e) {
        reuse = e.message;
    }
    check('the code cannot be reused', !!reuse && /not valid|expired|used/i.test(reuse), reuse);
} catch (err) {
    fail++;
    console.error('threw:', err.message);
} finally {
    await first.client.close().catch(() => {});
}

// The next agent session: a new process that has never seen the code.
const second = await session('pairing-e2e-next-session');
try {
    const docs = await second.call('list_documents');
    check(
        'a new process lists the open document with no code',
        (docs?.documents ?? []).length >= 1,
        docs,
    );
    const rect = await second.call('create_ellipse', {
        cx: 500,
        cy: 400,
        rx: 80,
        ry: 80,
        style: { fill: '#ff4f8b' },
    });
    check('and draws in it without connect', typeof rect?.id === 'number', rect);
    const scene = await second.call('describe_scene');
    check(
        'both processes drew into the same document',
        (scene.nodes ?? []).some((n) => n.type === 'Rect') &&
            (scene.nodes ?? []).some((n) => n.type === 'Ellipse'),
        scene.nodes?.map((n) => n.type),
    );
} catch (err) {
    fail++;
    console.error('threw:', err.message);
} finally {
    await second.client.close().catch(() => {});
    console.log(fail === 0 ? '\nPair-once flow OK.' : `\n${fail} check(s) failed.`);
    console.log(`(test credentials in ${HOME})`);
    process.exit(fail === 0 ? 0 : 1);
}
