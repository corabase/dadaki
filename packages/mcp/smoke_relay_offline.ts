/**
 * Relay behaviour, without a deployment.
 *
 * `smoke_relay.mjs` proves the real thing works against a real backend. This
 * proves what a real backend cannot show you: how MANY requests a call costs,
 * what the server does when the relay is unreachable, and that a stale pairing
 * code produces a sentence a human can act on. A stand-in backend is the only
 * way to count requests and to fail on demand.
 *
 *   node --experimental-strip-types packages/mcp/smoke_relay_offline.ts
 */

import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SERVER_ARGV, testEnv } from './harness.ts';

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
    if (ok) console.log(`  ok  ${label}`);
    else {
        failures++;
        console.error(`FAIL  ${label}`, detail ?? '');
    }
}

/** A stand-in for the app's agent-bridge function, recording every request. */
async function fakeRelay(opts: { claimable?: boolean } = {}) {
    const seen: Array<{ method: string; url: string }> = [];
    const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        seen.push({ method: req.method ?? '', url: req.url ?? '' });
        const send = (code: number, obj: unknown) =>
            res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
        const path = (req.url ?? '').split('?')[0];
        if (path.endsWith('/status')) return send(200, { attached: true });
        if (path.endsWith('/claim'))
            return opts.claimable === false
                ? send(404, { error: 'no such code' })
                : send(200, { token: 'a'.repeat(48) });
        if (path.endsWith('/call')) {
            const method = (body as { method?: string })?.method;
            if (method === 'describe')
                return send(200, {
                    ok: true,
                    value: { canvas: { x: 0, y: 0, width: 800, height: 600 }, nodes: [] },
                });
            if (method === 'createRect') return send(200, { ok: true, value: 7 });
            if (method === 'describeNode')
                return send(200, { ok: true, value: { id: 7, name: 'Rect 7', type: 'Rect' } });
            return send(200, { ok: true, value: null });
        }
        send(404, { error: 'unknown' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return { seen, origin: `http://127.0.0.1:${port}`, close: () => server.close() };
}

async function connected(origin: string, extra: string[] = [], home?: string) {
    const client = new Client({ name: 'relay-offline', version: '1.0.0' });
    await client.connect(
        new StdioClientTransport({
            command: process.execPath,
            env: testEnv(home ? { DADAKI_MCP_HOME: home } : {}),
            args: [...SERVER_ARGV, '--mode', 'relay', '--url', origin, ...extra],
        }),
    );
    return client;
}

const textOf = (r: unknown) =>
    ((r as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? '';

// ─── request economy ────────────────────────────────────────────────────
// Every call used to ask /status first, doubling the requests — and against a
// deployment that round-trip IS the cost of a drawing loop. The relay answers
// 409 the moment nothing is attached, so the call already carries that answer.
{
    // A trailing slash, because that is what the editor's setup line hands out.
    const relay = await fakeRelay();
    const client = await connected(`${relay.origin}/`, ['--token', 'b'.repeat(48)]);
    try {
        await client.callTool({
            name: 'create_rect',
            arguments: { x: 1, y: 2, width: 3, height: 4 },
        });
        relay.seen.length = 0;
        for (let i = 0; i < 5; i++)
            await client.callTool({ name: 'describe_scene', arguments: {} });
        const statuses = relay.seen.filter((r) => r.url.includes('/status')).length;
        const calls = relay.seen.filter((r) => r.url.includes('/call')).length;
        check('five tool calls cost five requests, not ten', statuses === 0 && calls === 5, {
            statuses,
            calls,
        });
        check(
            'a trailing slash in --url never doubles into //api',
            !relay.seen.some((r) => r.url.includes('//api')),
            relay.seen.map((r) => r.url).slice(0, 4),
        );
    } finally {
        await client.close().catch(() => {});
        relay.close();
    }
}

// ─── an unreachable deployment ──────────────────────────────────────────
// The failure has to name the relay. Reporting "no editor is attached" when
// the whole backend is down sends the human to the wrong button entirely.
{
    const client = await connected('http://127.0.0.1:9/');
    try {
        const started = Date.now();
        const r = await client.callTool({ name: 'describe_scene', arguments: {} });
        const secs = (Date.now() - started) / 1000;
        check('an unreachable relay fails fast', Boolean(r.isError) && secs < 20, {
            secs,
            text: textOf(r),
        });
        check(
            'and says it could not reach the relay',
            /could not reach the relay/.test(textOf(r)),
            textOf(r),
        );
    } finally {
        await client.close().catch(() => {});
    }
}

// ─── a code that is not good any more ───────────────────────────────────
{
    const relay = await fakeRelay({ claimable: false });
    const client = await connected(relay.origin);
    try {
        const r = await client.callTool({ name: 'connect', arguments: { code: 'AAAA-BBBB' } });
        check(
            'a dead code explains itself and points at the button',
            Boolean(r.isError) &&
                /expired|not valid/i.test(textOf(r)) &&
                /Connect agent/.test(textOf(r)),
            textOf(r),
        );
    } finally {
        await client.close().catch(() => {});
        relay.close();
    }
}

// ─── pair once ──────────────────────────────────────────────────────────
// The point of pairing: a code ONCE, then every later server process — MCP
// clients start one per session — works with no code and no `connect`.

/** A stand-in relay that speaks agent keys, with switches to fail on demand. */
async function keyedRelay() {
    const KEYS = [`dak_${'1'.repeat(64)}`, `dak_${'2'.repeat(64)}`];
    const docs = [
        { id: 'a'.repeat(16), docId: 'doc-1', title: 'Sticker', focusedAt: null, mostRecent: true },
        { id: 'b'.repeat(16), docId: 'doc-2', title: 'Poster', focusedAt: null, mostRecent: false },
    ];
    const state = {
        claims: 0,
        revoked: new Set<string>(),
        open: [...docs],
        seen: [] as Array<{ path: string; body: Record<string, unknown> | null }>,
    };
    const live = (key: unknown) =>
        typeof key === 'string' &&
        KEYS.slice(0, state.claims).includes(key) &&
        !state.revoked.has(key);
    const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
        const path = (req.url ?? '').split('?')[0].replace(/^.*agent-bridge\//, '');
        state.seen.push({ path, body });
        const send = (code: number, obj: unknown) =>
            res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
        if (path === 'claim') {
            const agentKey = KEYS[state.claims++];
            return send(200, { token: 'c'.repeat(48), agentKey, agentId: `agent-${state.claims}` });
        }
        if (path === 'unpair') {
            state.revoked.add(body?.agentKey);
            return send(200, { ok: true });
        }
        if (path === 'status') return send(200, { attached: false });
        if (path === 'documents') {
            if (!live(body?.agentKey)) return send(401, { code: 'revoked' });
            return send(200, { documents: state.open });
        }
        if (path === 'call') {
            if (body?.agentKey === undefined) return send(409, { ok: false });
            if (!live(body.agentKey)) return send(401, { ok: false, code: 'revoked' });
            if (state.open.length === 0)
                return send(409, { ok: false, code: 'no_document', documents: [] });
            const target = body.session
                ? state.open.find((d) => d.id === body.session)
                : state.open[0];
            if (!target)
                return send(409, { ok: false, code: 'session_gone', documents: state.open });
            if (body.method === 'describe') {
                return send(200, {
                    ok: true,
                    value: {
                        canvas: { x: 0, y: 0, width: 800, height: 600 },
                        nodes: [],
                        doc: target.title,
                    },
                });
            }
            if (body.method === 'createRect') return send(200, { ok: true, value: 7 });
            return send(200, { ok: true, value: { id: 7, in: target.title } });
        }
        send(404, { error: 'unknown' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return { state, docs, KEYS, origin: `http://127.0.0.1:${port}`, close: () => server.close() };
}

{
    const relay = await keyedRelay();
    const home = mkdtempSync(join(tmpdir(), 'dadaki-pair-once-'));
    const credFile = join(home, 'credentials.json');
    const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
        const r = await client.callTool({ name, arguments: args });
        return { error: Boolean(r.isError), text: textOf(r) };
    };
    const calls = () => relay.state.seen.filter((r) => r.path === 'call');

    // First ever process: not paired, and it says what to do — once.
    let client = await connected(relay.origin, [], home);
    try {
        const before = await tool(client, 'describe_scene');
        check(
            'unpaired, a tool says pairing is a one-time step',
            before.error &&
                /not paired/.test(before.text) &&
                /one-time/.test(before.text) &&
                /Connect agent/.test(before.text),
            before.text,
        );
        const paired = await tool(client, 'connect', { code: 'AAAA-BBBB' });
        const pairedBody = JSON.parse(paired.text || '{}');
        check(
            'connect pairs and says it is remembered',
            !paired.error && pairedBody.remembered === true,
            paired.text,
        );
        const claim = relay.state.seen.find((r) => r.path === 'claim');
        check(
            'the claim carries a label naming the client and machine',
            typeof claim?.body?.label === 'string' &&
                /relay-offline on /.test(String(claim.body.label)),
            claim?.body,
        );
        const saved = JSON.parse(readFileSync(credFile, 'utf8'));
        check(
            'the key is saved for this deployment',
            saved.relay?.[relay.origin]?.agentKey === relay.KEYS[0],
            saved,
        );
        check(
            'in an owner-only file',
            (statSync(credFile).mode & 0o777) === 0o600,
            (statSync(credFile).mode & 0o777).toString(8),
        );
        check(
            'in an owner-only directory',
            (statSync(home).mode & 0o077) === 0,
            (statSync(home).mode & 0o777).toString(8),
        );
    } finally {
        await client.close().catch(() => {});
    }

    // A brand-new process, as the next agent session would start: no code.
    relay.state.seen.length = 0;
    client = await connected(`${relay.origin}/`, [], home);
    try {
        const scene = await tool(client, 'describe_scene');
        check(
            'a new process works with no code and no connect',
            !scene.error && /Sticker/.test(scene.text),
            scene.text,
        );
        check(
            'it never asked to claim anything',
            !relay.state.seen.some((r) => r.path === 'claim'),
        );
        check(
            'its calls carry the key and no tab token',
            calls().length > 0 &&
                calls().every(
                    (r) => r.body?.agentKey === relay.KEYS[0] && r.body?.token === undefined,
                ),
            calls().map((r) => r.body),
        );

        const listed = JSON.parse((await tool(client, 'list_documents')).text || '{}');
        check(
            'list_documents shows every open document',
            listed.documents?.map((d: { title: string }) => d.title).join(',') === 'Sticker,Poster',
            listed,
        );
        const picked = await tool(client, 'use_document', { id: 'b'.repeat(16) });
        check('use_document picks one', !picked.error && /Poster/.test(picked.text), picked.text);
        relay.state.seen.length = 0;
        await tool(client, 'create_rect', { x: 1, y: 2, width: 3, height: 4 });
        check(
            'later calls go to the picked document',
            calls().every((r) => r.body?.session === 'b'.repeat(16)),
            calls().map((r) => r.body?.session),
        );
        const typo = await tool(client, 'use_document', { id: 'f'.repeat(16) });
        check(
            'an unknown id is refused up front',
            typo.error && /list_documents/.test(typo.text),
            typo.text,
        );

        // The picked tab closes: say so, change nothing, then follow focus.
        relay.state.open = [relay.docs[0]];
        const gone = await tool(client, 'create_rect', { x: 1, y: 2, width: 3, height: 4 });
        check(
            'a picked document that closed is reported, not swapped',
            gone.error && /no longer open/.test(gone.text) && /Sticker/.test(gone.text),
            gone.text,
        );
        relay.state.seen.length = 0;
        const after = await tool(client, 'describe_scene');
        check(
            'and the next call follows focus again',
            !after.error && calls().every((r) => r.body?.session === undefined),
            after.text,
        );

        // Nothing open: "open a document", never "give me a code".
        relay.state.open = [];
        const started = Date.now();
        const none = await tool(client, 'describe_scene');
        check(
            'with nothing open it says to open a document, not to pair',
            none.error &&
                /no Dadaki document is open/.test(none.text) &&
                !/8-character/.test(none.text),
            none.text,
        );
        check(
            'and gives up within the short wait',
            (Date.now() - started) / 1000 < 25,
            (Date.now() - started) / 1000,
        );
        relay.state.open = [...relay.docs];

        // Pairing again replaces this machine's key and retires the old one.
        relay.state.seen.length = 0;
        await tool(client, 'connect', { code: 'CCCC-DDDD' });
        const unpair = relay.state.seen.find((r) => r.path === 'unpair');
        check(
            'pairing again retires the previous key',
            unpair?.body?.agentKey === relay.KEYS[0],
            relay.state.seen.map((r) => r.path),
        );
        const saved = JSON.parse(readFileSync(credFile, 'utf8'));
        check(
            'and saves the new one',
            saved.relay?.[relay.origin]?.agentKey === relay.KEYS[1],
            saved,
        );

        // Revoked from the editor: the next call says so and the key is gone.
        relay.state.revoked.add(relay.KEYS[1]);
        const revoked = await tool(client, 'describe_scene');
        check(
            'a revoked agent is told it was revoked',
            revoked.error && /revoked/.test(revoked.text),
            revoked.text,
        );
        const afterRevoke = JSON.parse(readFileSync(credFile, 'utf8'));
        check(
            'and forgets the key on disk',
            afterRevoke.relay?.[relay.origin] === undefined,
            afterRevoke,
        );
        const next = await tool(client, 'describe_scene');
        check(
            'after which it asks to pair again',
            next.error && /not paired/.test(next.text),
            next.text,
        );
    } finally {
        await client.close().catch(() => {});
        relay.close();
    }
}

console.log(failures === 0 ? '\nall relay checks passed' : `\n${failures} relay check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
