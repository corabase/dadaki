/**
 * Bridge mode with several servers at once — the everyday case, since every
 * agent session starts its own server and they all want the fixed port.
 *
 * The second server used to fall back to a random port and print a new URL,
 * so the attached tab had to be re-attached: the bridge's version of "read me
 * a code again". Now it joins the server holding the port and its calls reach
 * the same tab; when the holder exits, it takes the port over and the tab
 * comes back to it on its own.
 *
 * No browser needed: a WebSocket client plays the tab, exactly as the page's
 * bridge does (dial the port with the token, answer each call by id).
 *
 *   node --experimental-strip-types packages/mcp/smoke_bridge_shared.ts
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';
import { freePort, SERVER_ARGV, testEnv } from './harness.ts';

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
    if (ok) console.log(`  ok  ${label}`);
    else {
        failures++;
        console.error(`FAIL  ${label}`, detail ?? '');
    }
}

const TOKEN = 'e'.repeat(48);
const port = await freePort();

/** Start a bridge server on the shared port, capturing what it prints. */
async function server(name: string) {
    const client = new Client({ name, version: '1.0.0' });
    const transport = new StdioClientTransport({
        command: process.execPath,
        env: testEnv(),
        args: [...SERVER_ARGV, '--mode', 'bridge', '--port', String(port), '--token', TOKEN],
        stderr: 'pipe',
    });
    let log = '';
    transport.stderr?.on('data', (d) => {
        log += String(d);
    });
    await client.connect(transport);
    return { client, log: () => log };
}

/**
 * The tab: dials the port, answers `describe` with its name, and — like the
 * real page — keeps redialling with a short backoff whenever it drops.
 */
function tab(name: string) {
    let socket: WebSocket | null = null;
    let stopped = false;
    let connections = 0;
    const open = () => {
        if (stopped) return;
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${TOKEN}`);
        socket = ws;
        ws.on('open', () => connections++);
        ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw)) as { id: number; method: string };
            ws.send(
                JSON.stringify({
                    id: msg.id,
                    ok: true,
                    value: {
                        canvas: { x: 0, y: 0, width: 100, height: 100 },
                        nodes: [],
                        tab: name,
                    },
                }),
            );
        });
        ws.on('close', () => setTimeout(open, 300));
        ws.on('error', () => {});
    };
    open();
    return {
        get connections() {
            return connections;
        },
        stop() {
            stopped = true;
            socket?.close();
        },
    };
}

const textOf = (r: unknown) =>
    ((r as { content?: Array<{ text?: string }> }).content ?? [])[0]?.text ?? '';
const describe = async (c: Client) => {
    const r = await c.callTool({ name: 'describe_scene', arguments: {} });
    return { error: Boolean(r.isError), text: textOf(r) };
};

const first = await server('first');
const page = tab('the tab');
await new Promise((r) => setTimeout(r, 500));
check('the first server reaches the tab', /the tab/.test((await describe(first.client)).text));

const second = await server('second');
await new Promise((r) => setTimeout(r, 300));
check(
    'a second server shares the port instead of moving off it',
    /holds 127\.0\.0\.1:\d+; sharing its tab/.test(second.log()) &&
        !/Falling back/.test(second.log()),
    second.log(),
);
check(
    'and still prints the same connect URL',
    second.log().includes(`agentBridge=${port}&token=${TOKEN}`),
    second.log(),
);
const viaSecond = await describe(second.client);
check(
    'its calls reach the same tab, with no re-attach',
    !viaSecond.error && /the tab/.test(viaSecond.text),
    viaSecond.text,
);
check('the tab never had to reconnect', page.connections === 1, page.connections);

// The first session ends. Its server exits; the second must take the port
// and the tab must find its way back without anyone touching a URL.
await first.client.close();
await new Promise((r) => setTimeout(r, 2_500));
check(
    'when the holder exits, the peer takes the port over',
    /took over the bridge/.test(second.log()),
    second.log(),
);
const afterTakeover = await describe(second.client);
check(
    'and the tab comes back to it on its own',
    !afterTakeover.error && /the tab/.test(afterTakeover.text),
    afterTakeover.text,
);

const docs = await second.client.callTool({ name: 'list_documents', arguments: {} });
check(
    'list_documents explains there is one tab in bridge mode',
    /single editor tab/.test(textOf(docs)),
    textOf(docs),
);

page.stop();
await second.client.close();
console.log(failures === 0 ? '\nshared bridge OK' : `\n${failures} shared-bridge check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
