#!/usr/bin/env -S node --experimental-strip-types

/**
 * Dadaki MCP server — lets an agent author vector artwork the way a designer
 * would: place shapes, style them, align and combine them, then LOOK at the
 * result and correct it.
 *
 * The tools are intent-level verbs, not mouse events. Pixel-driving the real
 * toolbar would be slow, brittle against UI changes, and agents are bad at
 * precise dragging. What carries over from "a human in front of the tool" is
 * the feedback loop, which `describe_scene` and `render_png` provide: every
 * mutating tool returns the affected node so the agent can immediately verify
 * placement without a round-trip.
 *
 * Every tool works in every mode. The mode decides only how a call reaches an
 * editor (see transport.ts) — and in both modes that editor is a tab the user
 * has open, never one this server owns. Nothing in the tool layer below knows
 * which is in use.
 *
 *   relay (default)  drive the user's tab in the hosted app. Paired once with
 *                    an 8-character code; after that this machine holds a key
 *                    for their account and attaches by itself
 *   bridge           drive the user's tab on this machine, over loopback
 *   --url <addr>     point either at a dev server, staging, or a deployment
 *
 * Usage (stdio):
 *   npx -y @dadaki/mcp                        # relay, against dadaki.com
 *   node --experimental-strip-types packages/mcp/src/index.ts --mode bridge
 */

import { hostname } from 'node:os';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createTransport, readConfig, rememberToken } from './config.ts';
import { type SceneDescription, summarizeForConnect } from './scene_summary.ts';

/**
 * Startup failures are ordinary user errors — a config still asking for a mode
 * that no longer exists, an address nothing answers on. An MCP client shows
 * the server's stderr and nothing else, so that message IS the diagnosis; a
 * stack trace printed above it only buries the line saying what to change.
 */
function fatal(err: unknown): never {
    console.error((err as Error)?.message ?? String(err));
    process.exit(1);
}

const { transport: session, notice } = await (async () => createTransport(readConfig()))().catch(
    fatal,
);
// Diagnostics go to stderr: stdout is the MCP wire protocol.
console.error(notice);

/**
 * Server-level guidance. Tool descriptions say what each verb does; this says
 * how to WORK — which is the part that decides whether the output is any good.
 * The failure mode without it is an agent that draws once, never looks, and
 * reports success on a drawing with overlapping shapes and stray outlines.
 */
const INSTRUCTIONS = `Dadaki is a real vector editor. You are drawing actual
vector geometry — paths, gradients, live text — not describing an image for
something else to render. The output is an SVG a designer can open and edit.

WORK IN A LOOP. This is the whole point of the tool:
  1. describe_scene — learn the canvas size and what ids exist.
  2. Draw or change something.
  3. render_png_image — LOOK at it.
  4. Fix what you see.
Step 3 is not optional. Coordinates and bounds will not tell you that a shape
sits 7px proud of another, that a silhouette has an unintended notch, or that
two colours vibrate against each other. Every serious mistake in a drawing is
one you can only see. Render after each meaningful stage, not just at the end.

COORDINATES: world units, y grows DOWNWARD, origin top-left. create_rect takes
a top-left corner; create_ellipse takes a centre; create_text takes a BASELINE
(so the glyphs sit above y). describe_scene reports the artboard rect — read it
rather than assuming a canvas size.

REACH FOR THE RIGHT TOOL:
  - import_svg is usually the fastest route to anything complex. Compose the
    drawing as SVG markup, import it, then refine with the other verbs.
  - create_path_data takes an SVG "d" string. Prefer it over create_path for
    curves; arcs cannot be expressed in the point form at all.
  - align and distribute are EXACT. Computing even spacing by hand is the thing
    most likely to come out subtly wrong.
  - boolean union/subtract/intersect produce real merged geometry, which is how
    you get clean single-outline marks instead of stacks of shapes.
  - fit_canvas_to_artwork before exporting an icon or logo, so it has no stray
    whitespace.

THINGS THAT WILL BITE:
  - Shapes get no stroke unless you ask for one, and text defaults to black.
    If something is invisible, check whether it is behind something else
    (send_to_back / bring_to_front) or the same colour as its background.
  - Text bounds are measured, so you can right-align or centre by arithmetic on
    the reported width — but only after the text exists; create it, read its
    bounds, then position it.
  - Every call is one undo step. If a drawing goes wrong, undo, or clear and
    start again — repairing a mess usually costs more than redoing it.

CONNECTING: do not ask the person for a pairing code up front. Just call the
tools. They act on the document the person most recently focused
(list_documents / use_document to pick another). Only if a tool says this agent
is not paired, or was revoked, ask them for the code from "Connect agent" and
call connect. That happens once per machine. If a tool says no document is
open, ask them to open one; no code is involved.

SOMEONE IS ALWAYS WATCHING: every mode drives a document open in a person's
own window, live, while they look at it. Use select so they can see which
object you are working on, and prefer several small labelled steps over one
large opaque one.`;

const server = new McpServer({ name: 'dadaki', version: '1.0.0' }, { instructions: INSTRUCTIONS });

/** Colours are CSS hex — the format agents produce most reliably. */
const hex = z
    .string()
    .regex(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, 'expected CSS hex, e.g. #ff0000');

const style = z
    .object({
        fill: hex.nullable().optional().describe('Fill colour, or null for no fill'),
        stroke: hex.nullable().optional().describe('Stroke colour, or null for no stroke'),
        strokeWidth: z.number().positive().optional(),
        opacity: z.number().min(0).max(1).optional(),
        cornerRadius: z.number().min(0).optional(),
    })
    .optional();

/** One id or several — every styling/arranging verb accepts both. */
const ids = z.union([z.number(), z.array(z.number())]);

const asText = (value: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

/**
 * Register a tool whose result is JSON. Errors are returned as tool errors
 * (rather than thrown) so the agent can read the message and retry.
 */
function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    schema: S,
    run: (args: z.objectOutputType<S, z.ZodTypeAny>) => Promise<unknown>,
) {
    const handler = async (args: Record<string, unknown>): Promise<CallToolResult> => {
        try {
            return asText(await run(args as z.objectOutputType<S, z.ZodTypeAny>));
        } catch (err) {
            return { isError: true, content: [{ type: 'text', text: (err as Error).message }] };
        }
    };
    // registerTool infers its callback's argument from the *concrete* schema,
    // which can't be reconciled with this wrapper's generic one. The handler's
    // return type is checked above; only the argument type is being asserted.
    server.registerTool(name, { description, inputSchema: schema }, handler as never);
}

/** Create a node, then report it back so the agent can verify placement. */
async function created(method: string, args: unknown[]) {
    const id = await session.call<number>(method, args);
    return { id, node: await session.call('describeNode', [id]) };
}

// ─── Connecting ─────────────────────────────────────────────────────────

/** The optional, relay-only parts of a transport. */
type Pairable = {
    mode: string;
    claim?: (code: string, label?: string) => Promise<{ token: string; remembered: boolean }>;
    documents?: () => Promise<
        Array<{ id: string; docId: string | null; title: string | null; mostRecent: boolean }>
    >;
    pin?: (id: string | undefined) => Promise<unknown>;
    pinnedDocument?: { id: string; title: string | null };
};
const pairable = session as unknown as Pairable;

/**
 * What the person sees next to this agent in their list of paired agents, so
 * they can tell which one to revoke: the client that launched us, and where.
 */
function agentLabel(): string {
    const client = server.server.getClientVersion()?.name ?? 'MCP agent';
    return `${client} on ${hostname().replace(/\.local$/, '')}`;
}

tool(
    'connect',
    'Pair this agent with the person\'s Dadaki account. A ONE-TIME step: only call it when a tool says this agent is not paired, or that its pairing was revoked. Do not call it pre-emptively, and do not ask for a code otherwise — once paired, every tool just works in every later session, on whatever document the person has open. To pair, ask them to click "Connect agent" in the Dadaki editor header and read you the 8-character code, then pass it here.',
    {
        code: z
            .string()
            .min(6)
            .describe('The 8-character code from the editor, e.g. "K7F2-QD9M" (dashes optional)'),
    },
    async (a) => {
        if (typeof pairable.claim !== 'function') {
            throw new Error(
                `this server is running in ${pairable.mode} mode, which attaches directly and has ` +
                    'no pairing step — connect is only for relay mode (the hosted app).',
            );
        }
        const { token, remembered } = await pairable.claim(a.code, agentLabel());
        if (!remembered) rememberToken(token);
        // Prove it end to end rather than reporting a pairing that turns out to
        // drive nothing: if the tab is really there, describe answers.
        const scene = await session.call<SceneDescription>('describe');
        return {
            connected: true,
            remembered,
            note: remembered
                ? 'Paired. This machine stays paired with their account: later sessions need no code, and tools act on the document they most recently focused (see list_documents). They can revoke this agent from the editor.'
                : 'Connected to this one tab only, because the person is signed out of Dadaki. If they sign in and pair again, the pairing is remembered and no further codes are needed.',
            ...summarizeForConnect(scene),
        };
    },
);

tool(
    'list_documents',
    'List the Dadaki documents the person has open right now, most recently focused first. Every tool acts on the most recently focused one unless you pick another with use_document. Call this when they mention a document by name, or when several are open.',
    {},
    async () => {
        if (typeof pairable.documents !== 'function') {
            return {
                mode: pairable.mode,
                note: 'Bridge mode drives the single editor tab attached to this machine; there is nothing to choose between.',
            };
        }
        const documents = await pairable.documents();
        const picked = pairable.pinnedDocument;
        return {
            following: picked
                ? `the document you picked: ${picked.title ?? 'Untitled'} (${picked.id})`
                : 'the most recently focused document',
            documents: documents.map((d) => ({ ...d, picked: d.id === picked?.id })),
            ...(documents.length === 0
                ? { note: 'No document is open. Ask the person to open one in Dadaki.' }
                : {}),
        };
    },
);

tool(
    'use_document',
    'Choose which open Dadaki document later tools act on, by an id from list_documents. Omit the id to go back to following whichever document the person most recently focused (the default).',
    { id: z.string().optional().describe('An id from list_documents; omit to follow focus') },
    async (a) => {
        if (typeof pairable.pin !== 'function') {
            throw new Error(
                'bridge mode drives the single editor tab attached to this machine; there is nothing to choose between.',
            );
        }
        await pairable.pin(a.id);
        const scene = await session.call<SceneDescription>('describe');
        return {
            following: a.id ? `document ${a.id}` : 'the most recently focused document',
            ...summarizeForConnect(scene),
        };
    },
);

// ─── Seeing ─────────────────────────────────────────────────────────────

tool(
    'describe_scene',
    'Describe the document: the canvas (artboard) rect, plus every object with its id, type, world-space bounds [x,y,w,h], fill, stroke, rotation and opacity. Call this before editing to learn what ids to target and how big the canvas is, and after editing to confirm the result.',
    {},
    () => session.call('describe'),
);

tool(
    'render_png',
    'Base64 PNG of the canvas, as text. Prefer render_png_image — it returns the same render as an actual image, which you can look at; this one hands you a very large base64 string and is only useful if your client cannot display images.',
    { scale: z.number().positive().max(8).optional().describe('Pixels per world unit, default 2') },
    async (a) => ({ image: await session.call<string>('toPNG', [a.scale ?? 2]) }),
);

server.registerTool(
    'render_png_image',
    {
        description:
            'Render the canvas to an image so you can SEE the artwork. Use this after making changes to check composition, spacing and colour — bounds alone will not tell you whether a drawing looks right, and most mistakes worth catching are only visible this way.',
        inputSchema: {},
    },
    async () => ({
        content: [
            {
                type: 'image' as const,
                data: await session.call<string>('toPNG', [2]),
                mimeType: 'image/png',
            },
        ],
    }),
);

tool(
    'export_svg',
    'Export the finished artwork as an SVG string. This is the deliverable — real vector output, not a raster approximation.',
    {},
    async () => ({ svg: await session.call<string>('toSVG') }),
);

// ─── Creating ───────────────────────────────────────────────────────────

tool(
    'create_rect',
    'Draw a rectangle. x,y is the top-left corner in world units; y grows downward.',
    {
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
        style,
    },
    (a) => created('createRect', [a.x, a.y, a.width, a.height, a.style]),
);

tool(
    'create_ellipse',
    'Draw an ellipse from its centre and radii. For a circle, pass equal rx and ry.',
    { cx: z.number(), cy: z.number(), rx: z.number().positive(), ry: z.number().positive(), style },
    (a) => created('createEllipse', [a.cx, a.cy, a.rx, a.ry, a.style]),
);

tool(
    'create_polygon',
    'Draw a regular polygon (triangle = 3 sides, hexagon = 6, …) from its centre.',
    {
        cx: z.number(),
        cy: z.number(),
        radius: z.number().positive(),
        sides: z.number().int().min(3),
        style,
    },
    (a) => created('createPolygon', [a.cx, a.cy, a.radius, a.sides, a.style]),
);

tool(
    'create_star',
    'Draw a star from its centre, with an outer and inner radius.',
    {
        cx: z.number(),
        cy: z.number(),
        outerRadius: z.number().positive(),
        innerRadius: z.number().positive(),
        points: z.number().int().min(3),
        style,
    },
    (a) => created('createStar', [a.cx, a.cy, a.outerRadius, a.innerRadius, a.points, a.style]),
);

tool(
    'create_path',
    'Draw an arbitrary path through a list of points. Omit the control points for straight segments; supply cp1/cp2 (absolute coordinates) for curves.',
    {
        points: z
            .array(
                z.object({
                    x: z.number(),
                    y: z.number(),
                    cp1x: z.number().optional(),
                    cp1y: z.number().optional(),
                    cp2x: z.number().optional(),
                    cp2y: z.number().optional(),
                }),
            )
            .min(2),
        closed: z.boolean().optional().describe('Close the path back to the first point'),
        style,
    },
    (a) => created('createPath', [a.points, a.closed ?? false, a.style]),
);

tool(
    'create_path_data',
    'Draw a path from an SVG "d" attribute, e.g. "M 0 0 L 100 0 A 50 50 0 1 1 0 100 Z". Prefer this over create_path for anything with curves or arcs — it is the notation you already know, and avoids hand-computing control points.',
    { d: z.string().min(1), style },
    (a) => created('createPathData', [a.d, a.style]),
);

tool(
    'import_svg',
    'Import a whole SVG document onto the canvas, returning the ids it created. This is usually the FASTEST route to complex artwork: compose the drawing as SVG markup, import it, then refine it with the other tools. Gradients, groups and transforms are preserved.',
    { svg: z.string().min(1).describe('A complete <svg>…</svg> document') },
    async (a) => {
        const ids = await session.call<number[]>('importSVG', [a.svg]);
        return { ids, scene: await session.call('describe') };
    },
);

tool(
    'create_text',
    'Place a text object with its baseline starting at x,y. Defaults to black; pass style.fill for another colour.',
    {
        x: z.number(),
        y: z.number(),
        text: z.string(),
        fontSize: z.number().positive().optional(),
        style,
    },
    (a) => created('createText', [a.x, a.y, a.text, a.fontSize ?? 16, a.style]),
);

// ─── Styling ────────────────────────────────────────────────────────────

tool(
    'set_fill',
    'Set the fill colour of one or more objects. Pass null to remove the fill.',
    { ids, color: hex.nullable() },
    async (a) => {
        await session.call('setFill', [a.ids, a.color]);
        return { ok: true };
    },
);

tool(
    'set_gradient',
    'Fill objects with a linear or radial gradient. Stops run 0→1. For linear, angle is in degrees: 0 = left→right, 90 = top→bottom.',
    {
        ids,
        type: z.enum(['linear', 'radial']),
        stops: z
            .array(z.object({ offset: z.number().min(0).max(1), color: hex }))
            .min(2)
            .describe('At least two colour stops'),
        angle: z.number().optional().describe('Linear only; degrees, default 90 (top→bottom)'),
    },
    async (a) => {
        await session.call('setGradient', [
            a.ids,
            { type: a.type, stops: a.stops, angle: a.angle },
        ]);
        return { ok: true };
    },
);

tool(
    'set_text',
    'Change a text object’s content and/or typography. Only the properties you supply change.',
    {
        id: z.number(),
        text: z.string().optional(),
        fontSize: z.number().positive().optional(),
        fontFamily: z
            .string()
            .optional()
            .describe('Any Google Fonts family, by its exact name — "Instrument Serif".'),
        align: z.enum(['left', 'center', 'right']).optional(),
        weight: z.number().min(100).max(900).optional().describe('400 normal, 700 bold'),
        italic: z.boolean().optional(),
        letterSpacing: z.number().optional(),
        lineHeight: z.number().positive().optional(),
    },
    async (a) => {
        const { id, ...opts } = a;
        await session.call('setText', [id, opts]);
        return { node: await session.call('describeNode', [id]) };
    },
);

tool(
    'set_stroke',
    'Set the stroke colour (and optionally width) of one or more objects. Pass null to remove the stroke.',
    { ids, color: hex.nullable(), width: z.number().positive().optional() },
    async (a) => {
        await session.call('setStroke', [a.ids, a.color, a.width]);
        return { ok: true };
    },
);

tool(
    'set_opacity',
    'Set opacity (0 = transparent, 1 = opaque) on one or more objects.',
    { ids, opacity: z.number().min(0).max(1) },
    async (a) => {
        await session.call('setOpacity', [a.ids, a.opacity]);
        return { ok: true };
    },
);

tool(
    'set_corner_radius',
    'Round the corners of one or more objects.',
    { ids, radius: z.number().min(0) },
    async (a) => {
        await session.call('setCornerRadius', [a.ids, a.radius]);
        return { ok: true };
    },
);

// ─── Arranging ──────────────────────────────────────────────────────────

tool(
    'move',
    'Move one or more objects by a relative offset.',
    { ids, dx: z.number(), dy: z.number() },
    async (a) => {
        await session.call('move', [a.ids, a.dx, a.dy]);
        return { ok: true };
    },
);

tool(
    'set_position',
    'Move a single object so the top-left of its bounds — the x,y describe_scene reports — sits at an absolute x,y.',
    { id: z.number(), x: z.number(), y: z.number() },
    async (a) => {
        await session.call('setPosition', [a.id, a.x, a.y]);
        return { node: await session.call('describeNode', [a.id]) };
    },
);

tool(
    'resize',
    'Resize a single object to an absolute width and height.',
    { id: z.number(), width: z.number().positive(), height: z.number().positive() },
    async (a) => {
        await session.call('resize', [a.id, a.width, a.height]);
        return { node: await session.call('describeNode', [a.id]) };
    },
);

tool(
    'rotate',
    'Set a single object’s rotation in degrees (absolute, not relative).',
    { id: z.number(), degrees: z.number() },
    async (a) => {
        await session.call('rotate', [a.id, a.degrees]);
        return { ok: true };
    },
);

tool(
    'align',
    'Align objects to a shared edge or centre line. Prefer this over computing coordinates yourself — it is exact.',
    {
        ids: z.array(z.number()).min(2),
        mode: z.enum(['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom']),
    },
    async (a) => {
        await session.call('align', [a.ids, a.mode]);
        return { ok: true };
    },
);

tool(
    'distribute',
    'Space objects evenly along an axis. Prefer this over computing spacing yourself.',
    { ids: z.array(z.number()).min(3), axis: z.enum(['h', 'v']) },
    async (a) => {
        await session.call('distribute', [a.ids, a.axis]);
        return { ok: true };
    },
);

tool(
    'bring_to_front',
    'Move an object to the top of the paint order (in front of everything else).',
    { id: z.number() },
    async (a) => {
        await session.call('bringToFront', [a.id]);
        return { ok: true };
    },
);

tool(
    'send_to_back',
    'Move an object to the bottom of the paint order (behind everything else).',
    { id: z.number() },
    async (a) => {
        await session.call('sendToBack', [a.id]);
        return { ok: true };
    },
);

// ─── Canvas ─────────────────────────────────────────────────────────────

tool(
    'set_canvas',
    'Resize or recolour the artboard — the frame the artwork is composed within and exported to. Pass background null for transparent.',
    {
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
        background: hex.nullable().optional(),
    },
    async (a) => {
        await session.call('setCanvas', [
            { width: a.width, height: a.height, background: a.background },
        ]);
        return { canvas: (await session.call<{ canvas: unknown }>('describe')).canvas };
    },
);

tool(
    'fit_canvas_to_artwork',
    'Shrink the artboard to hug the artwork, with an optional margin. Use this before exporting an icon or logo so it has no stray whitespace.',
    { margin: z.number().min(0).optional() },
    async (a) => {
        await session.call('fitCanvasToArtwork', [a.margin ?? 0]);
        return { canvas: (await session.call<{ canvas: unknown }>('describe')).canvas };
    },
);

// ─── Structuring ────────────────────────────────────────────────────────

tool(
    'group',
    'Group objects so they can be moved and styled as one.',
    { ids: z.array(z.number()).min(2) },
    async (a) => ({ id: await session.call<number>('group', [a.ids]) }),
);

tool('ungroup', 'Dissolve a group, keeping its children.', { id: z.number() }, async (a) => {
    await session.call('ungroup', [a.id]);
    return { ok: true };
});

tool('duplicate', 'Copy an object.', { id: z.number() }, async (a) =>
    created('duplicate', [a.id]).then((r) => r),
);

tool('delete', 'Remove one or more objects.', { ids }, async (a) => {
    await session.call('remove', [a.ids]);
    return { ok: true };
});

tool(
    'clear',
    'Delete everything and start from a blank canvas. Use this when a drawing has gone wrong and is easier to redo than to repair — it is a single undo step, so it is recoverable.',
    {},
    async () => {
        await session.call('clear');
        return { ok: true };
    },
);

tool(
    'rename',
    'Give an object a meaningful name (shows in the layers panel and in describe_scene).',
    { id: z.number(), name: z.string() },
    async (a) => {
        await session.call('rename', [a.id, a.name]);
        return { ok: true };
    },
);

tool(
    'boolean',
    'Combine shapes into one path: union (merge), subtract (cut the front shapes out of the back one), intersect (keep the overlap), exclude (keep everything but the overlap).',
    {
        ids: z.array(z.number()).min(2),
        op: z.enum(['union', 'subtract', 'intersect', 'exclude']),
    },
    async (a) => ({ id: await session.call<number | null>('boolean', [a.ids, a.op]) }),
);

// ─── Session ────────────────────────────────────────────────────────────

tool(
    'select',
    'Select objects in the editor. In bridge mode this is how the person watching sees which object you are working on — select before a series of edits so your work is followable. Pass an empty list to deselect.',
    { ids: z.union([z.number(), z.array(z.number())]) },
    async (a) => {
        await session.call('select', [a.ids]);
        return { ok: true };
    },
);

tool('undo', 'Undo the last change.', {}, async () => {
    await session.call('undo');
    return { ok: true };
});

tool('redo', 'Redo the last undone change.', {}, async () => {
    await session.call('redo');
    return { ok: true };
});

const shutdown = async () => {
    await session.close();
    process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const stdio = new StdioServerTransport();
// An MCP client shuts a server down by closing its stdin, and nothing else
// would stop us: bridge mode holds a listening socket, which keeps the event
// loop alive indefinitely. Every client restart would leave an orphan behind,
// each still holding the fixed bridge port — so the next server could not have
// it, and the connect URL that is supposed to be stable would change.
stdio.onclose = shutdown;
process.stdin.on('end', shutdown);

await server.connect(stdio);
