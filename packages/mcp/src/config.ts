/**
 * Mode selection for the MCP server.
 *
 * Every tool works in every mode — the mode only decides how calls reach an
 * editor. Configuration is via environment variables because MCP clients
 * launch servers from a JSON config where `env` is the natural place to put
 * this; CLI flags are accepted too for running it by hand.
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EditorTransport } from './transport.ts';
import { BridgeTransport } from './transport_bridge.ts';
import { RelayTransport } from './transport_relay.ts';

export type Mode = 'relay' | 'bridge';

/**
 * Modes that used to exist: the server launched its own Chrome via puppeteer
 * and served the local build to it. They are gone, and the flags are kept only
 * to say so — a stale config should be told what to change, not silently run
 * in a mode the user did not pick.
 */
const REMOVED_MODES = ['headless', 'headful'] as const;

/**
 * Default bridge port. Fixed, not ephemeral, so the connect URL is the SAME
 * every run — an attached tab keeps working across server restarts instead of
 * needing the URL re-pasted each time.
 */
const DEFAULT_BRIDGE_PORT = 7331;

/**
 * Where this machine keeps what it knows about Dadaki, outside any repo so it
 * is never committed. `DADAKI_MCP_HOME` moves it, which is how the tests keep
 * their throwaway credentials out of a real home directory.
 */
function dadakiHome(): string {
    return process.env.DADAKI_MCP_HOME || join(homedir(), '.dadaki');
}

/**
 * The bridge token (and, for older pairings, a relay tab token). A token
 * regenerated per run would reject the previously attached tab on every
 * restart, which makes bridge mode unusable in practice: the whole point is
 * that you attach once and forget about it.
 */
const tokenFile = () => join(dadakiHome(), 'agent-bridge.json');

/**
 * Paired agent keys, one per deployment. A key is a long-lived credential for
 * the account that paired it, so it lives in its own owner-only file, and it is
 * keyed by origin so pairing with staging never overwrites production.
 */
export const credentialsFile = () => join(dadakiHome(), 'credentials.json');

/** Write a secret file: owner-only directory, owner-only file. */
function writeSecret(file: string, value: unknown) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    // writeFileSync's mode only applies when it creates the file.
    chmodSync(file, 0o600);
}

/** What a successful pairing leaves on this machine. */
export interface PairedAgent {
    agentKey: string;
    agentId?: string;
    label?: string;
    pairedAt?: string;
}

interface CredentialsFile {
    version: 1;
    relay: Record<string, PairedAgent>;
}

/** `https://dadaki.com/` and `https://dadaki.com` are the same deployment. */
export function originKey(origin: string): string {
    try {
        return new URL(origin).origin;
    } catch {
        return origin.replace(/\/+$/, '');
    }
}

function readCredentials(): CredentialsFile {
    try {
        const raw = JSON.parse(readFileSync(credentialsFile(), 'utf8')) as Partial<CredentialsFile>;
        if (raw && typeof raw.relay === 'object' && raw.relay) {
            return { version: 1, relay: raw.relay };
        }
    } catch {
        // Not paired yet, or unreadable: either way, nothing to use.
    }
    return { version: 1, relay: {} };
}

/** The key this machine holds for a deployment, if it has paired with it. */
export function loadAgentKey(origin: string): PairedAgent | undefined {
    const found = readCredentials().relay[originKey(origin)];
    return found?.agentKey ? found : undefined;
}

/** Remember a pairing, so every later server process starts already paired. */
export function saveAgentKey(origin: string, agent: PairedAgent): boolean {
    const creds = readCredentials();
    creds.relay[originKey(origin)] = agent;
    try {
        writeSecret(credentialsFile(), creds);
        return true;
    } catch (err) {
        console.error(
            `[dadaki-mcp] paired, but could not save the key to ${credentialsFile()} ` +
                `(${(err as Error).message}). The next session will need a code again.`,
        );
        return false;
    }
}

/** Drop a key the deployment has told us is revoked. */
export function forgetAgentKey(origin: string) {
    const creds = readCredentials();
    if (!creds.relay[originKey(origin)]) return;
    delete creds.relay[originKey(origin)];
    try {
        writeSecret(credentialsFile(), creds);
    } catch {
        // Leaving a revoked key on disk is harmless: the relay refuses it.
    }
}

/**
 * Remember a token that came from somewhere else — a pairing code redeemed
 * while signed out, which yields a token for one tab and no account key.
 */
export function rememberToken(token: string) {
    try {
        writeSecret(tokenFile(), { token });
    } catch (err) {
        console.error(
            `[dadaki-mcp] connected, but could not save the token to ${tokenFile()} ` +
                `(${(err as Error).message}). You will need a fresh code after a restart.`,
        );
    }
}

function persistentToken(): string {
    try {
        const saved = JSON.parse(readFileSync(tokenFile(), 'utf8')) as { token?: string };
        if (saved.token) return saved.token;
    } catch {
        // No token yet (or an unreadable one) — mint a fresh one below.
    }
    const token = randomBytes(24).toString('hex');
    try {
        // Owner-only: it is a remote-control credential for your documents.
        writeSecret(tokenFile(), { token });
    } catch (err) {
        console.error(
            `[dadaki-mcp] could not persist the bridge token to ${tokenFile()} ` +
                `(${(err as Error).message}). Attached tabs will need re-attaching ` +
                'after a restart.',
        );
    }
    return token;
}

export interface Config {
    mode: Mode;
    /** Load this URL instead of the bundled build (dev server, staging, cloud). */
    url?: string;
    /** Bridge only: port to listen on (0 = pick a free one). */
    port: number;
    /** Bridge only: the shared secret an editor must present. */
    token: string;
}

function envFlag(name: string): boolean {
    const v = process.env[name];
    return v === '1' || v === 'true';
}

export function readConfig(argv: string[] = process.argv.slice(2)): Config {
    const args = new Map<string, string>();
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const eq = a.indexOf('=');
        if (eq !== -1) args.set(a.slice(2, eq), a.slice(eq + 1));
        else args.set(a.slice(2), argv[i + 1]?.startsWith('--') ? 'true' : (argv[++i] ?? 'true'));
    }

    const rawMode = args.get('mode') ?? process.env.DADAKI_MCP_MODE;
    if (
        (rawMode !== undefined &&
            REMOVED_MODES.includes(rawMode as (typeof REMOVED_MODES)[number])) ||
        envFlag('DADAKI_MCP_HEADFUL')
    ) {
        throw new Error(
            `[dadaki-mcp] ${rawMode ?? 'headful'} mode has been removed. It launched a ` +
                'browser of its own, which meant shipping puppeteer — a Chrome download — ' +
                'to every install, for a mode that only worked from a repo checkout. Use ' +
                '`--mode relay` for the hosted app (the default) or `--mode bridge` for an ' +
                'editor running on this machine; both drive a tab you already have open.',
        );
    }
    // Relay is the default because it is the arrangement that needs nothing
    // set up: open the app, click "Connect agent", give the agent the code.
    const mode: Mode = rawMode === 'bridge' ? 'bridge' : 'relay';

    const url = args.get('url') ?? process.env.DADAKI_MCP_URL;
    const explicitPort = args.get('port') ?? process.env.DADAKI_MCP_PORT;
    const port = explicitPort !== undefined ? Number(explicitPort) || 0 : DEFAULT_BRIDGE_PORT;
    // Explicit token wins; otherwise reuse the one on disk so a restart doesn't
    // orphan an attached tab. Still a secret the page must be HANDED — nothing
    // attaches by discovering the port.
    const token = args.get('token') ?? process.env.DADAKI_MCP_TOKEN ?? persistentToken();

    return { mode, url, port, token };
}

/** Does `base` point at this machine? Only then can a page there reach the bridge. */
function isLoopback(base: string): boolean {
    try {
        const host = new URL(base).hostname;
        return (
            host === 'localhost' ||
            host.endsWith('.localhost') ||
            host === '127.0.0.1' ||
            host === '[::1]' ||
            host === '::1'
        );
    } catch {
        return false;
    }
}

/**
 * Is something serving `base`? Used only to make the startup notice honest,
 * so a short timeout and a swallowed error are the right behaviour — a slow or
 * unreachable editor must never delay or fail the server itself.
 */
async function editorReachable(base: string): Promise<boolean> {
    try {
        const res = await fetch(base, {
            method: 'GET',
            signal: AbortSignal.timeout(1500),
        });
        return res.ok;
    } catch {
        return false;
    }
}

/** Build the transport for a config, and describe how to reach it. */
export async function createTransport(
    cfg: Config,
): Promise<{ transport: EditorTransport; notice: string }> {
    if (cfg.mode === 'relay') {
        // The hosted app: both sides connect outward and its backend pairs
        // them. A browser on a public origin cannot reach loopback at all, so
        // this is the only arrangement that works against a deployment.
        const origin = cfg.url ?? 'https://dadaki.com';
        const base = origin.replace(/\/+$/, '');
        // A key from the environment wins (CI, a shared config); otherwise the
        // one this machine saved the first time it paired.
        const envKey = process.env.DADAKI_MCP_AGENT_KEY;
        const saved = envKey ? { agentKey: envKey } : loadAgentKey(origin);
        const transport = new RelayTransport({
            origin,
            token: cfg.token,
            agentKey: saved?.agentKey,
            onPaired: (agent) => {
                if (!envKey) saveAgentKey(origin, agent);
            },
            onRevoked: () => {
                if (!envKey) forgetAgentKey(origin);
            },
        });
        if (saved) {
            return {
                transport,
                notice:
                    `[dadaki-mcp] relay mode — ${base}\n` +
                    `[dadaki-mcp] paired${saved.label ? ` as "${saved.label}"` : ''}; tools act on the ` +
                    'document you most recently focused\n' +
                    '[dadaki-mcp] in Dadaki. No code needed. Revoke it from the agent menu in the editor header.',
            };
        }
        const live = await transport.attached();
        return {
            transport,
            notice:
                `[dadaki-mcp] relay mode — ${base}\n` +
                (live
                    ? '[dadaki-mcp] an editor is already attached to this session.\n'
                    : `[dadaki-mcp] not paired yet. Once only: open a document at ${base}, click\n` +
                      '[dadaki-mcp] "Connect agent", and give the agent the 8-character code (it calls\n' +
                      '[dadaki-mcp] `connect`). Signed in, that pairing is remembered on this machine.\n'),
        };
    }

    // Bridge: the editor running on this machine. The server listens and the
    // page dials in, so the only thing it owns is a socket.
    const transport = new BridgeTransport({ port: cfg.port, token: cfg.token });
    const port = await transport.listen();
    const base = cfg.url ?? 'http://localhost:5199/';
    const sep = base.includes('?') ? '&' : '?';
    const connectUrl = `${base}${sep}agentBridge=${port}&token=${cfg.token}`;
    // What a call says when no tab is attached. A browser that attached once
    // keeps the credentials and reattaches by itself, so for most people the
    // fix is just "open the editor"; the URL is only for a first attach.
    transport.attachHint =
        `no editor tab is attached. Ask the person to open their local editor (${base}). A tab ` +
        'that was attached once reattaches by itself; in a browser that never has, open this ' +
        `URL once: ${connectUrl}`;
    const shared = transport.isPeer
        ? '[dadaki-mcp] (another dadaki-mcp holds this port; calls go through it to the same tab)\n'
        : '';

    // A hosted editor cannot dial loopback — Chrome's Local Network Access
    // checks block it — so the bridge is the wrong mode against one, and
    // the tab that tried gets a device-access prompt for its trouble. Say
    // so instead of printing a URL that can only fail.
    if (!isLoopback(base)) {
        return {
            transport,
            notice:
                `[dadaki-mcp] bridge mode — listening on 127.0.0.1:${port}\n` +
                `[dadaki-mcp] WARNING: --url points at ${base}, which is not this machine.\n` +
                '[dadaki-mcp] A page served from there cannot reach a loopback port, so no\n' +
                '[dadaki-mcp] editor can attach to this bridge. Use --mode relay for a hosted\n' +
                '[dadaki-mcp] editor, or drop --url to drive one running locally.',
        };
    }

    // The bridge listening says nothing about whether there is an editor to
    // attach. Printing a URL to a dev server that isn't running produces a
    // dead link and no clue why — so check, and say which half is missing.
    const reachable = await editorReachable(base);
    const warning = reachable
        ? ''
        : `\n[dadaki-mcp] NOTE: nothing is serving ${base} yet, so that URL will not load.\n` +
          '[dadaki-mcp] Start the editor first (`pnpm dev` for the local app), or pass\n' +
          '[dadaki-mcp] --url <address> if your editor runs somewhere else.';

    return {
        transport,
        notice:
            `[dadaki-mcp] bridge mode — listening on 127.0.0.1:${port}\n` +
            shared +
            '[dadaki-mcp] open your editor with this URL to attach it (once per browser):\n' +
            `\n    ${connectUrl}\n\n` +
            '[dadaki-mcp] the tab stays attached across reloads until you clear it.' +
            warning,
    };
}
