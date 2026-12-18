/** Replay, Edit, Sessions, Collections, Automate/Fuzz commands */

import { getClient } from "../client";
import { decodeRaw, formatHttpRaw, splitRaw } from "../output";
import { CREATE_AUTOMATE_SESSION, GET_AUTOMATE_SESSION, START_AUTOMATE_TASK } from "../graphql";
import type { OutputOpts } from "../types";
import {
  type AnyReplaySession,
  type Client,
  type ConnectionInfoInput,
  type ReplayEntryHttp,
  type ReplayHttpRequestInput,
  type ReplayRequestSource,
  type ReplaySessionHttp,
  ReplaySessionKind,
  type ReplayTask,
} from "@caido/sdk-client";

export interface ConnectionOverrides {
  sni?: string;
  connectHost?: string;
  connectPort?: number;
  connectTls?: boolean;
}

/**
 * Editing a replay session is an explicit, named operation: the caller must
 * declare intent — keep the current name (--no-name-change/--nonach) or set a
 * new one (--new-name). This prevents silently leaving a stale auto-name.
 */
export type NameChange = { kind: "keep" } | { kind: "rename"; name: string };

export interface RawEdits {
  method?: string;
  path?: string;
  setHeaders: string[];
  removeHeaders: string[];
  body?: string;
  replacements: string[];
}

function buildConnection(host: string, port: number, isTLS: boolean, overrides?: ConnectionOverrides): ConnectionInfoInput {
  const connection: ConnectionInfoInput = {
    host: overrides?.connectHost ?? host,
    port: overrides?.connectPort ?? port,
    isTLS: overrides?.connectTls ?? isTLS,
  };
  if (overrides?.sni) connection.SNI = overrides.sni;
  return connection;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function resolveRaw(raw: string): Promise<string> {
  if (raw === "-") return readStdin();

  if (raw.startsWith("@")) {
    const { readFile } = await import("node:fs/promises");
    const { resolve } = await import("node:path");
    return readFile(resolve(raw.slice(1)), "utf-8");
  }

  return normalizeRaw(raw);
}

export function normalizeRaw(raw: string): string {
  if (raw.includes("\r\n")) return raw;
  return raw.replace(/\\([rnt\\])/g, (_, ch) => {
    switch (ch) {
      case "r": return "\r";
      case "n": return "\n";
      case "t": return "\t";
      case "\\": return "\\";
      default: return ch;
    }
  });
}

/**
 * Normalize a raw request's HEADER line endings to CRLF, so a replay session
 * created from scratch is never built with bare-LF (\n) line endings. Only the
 * header section is touched; the body is left byte-exact (it may legitimately
 * contain \n, e.g. JSON or multipart). Idempotent — re-running is a no-op.
 */
export function ensureHeaderCrlf(raw: string): string {
  const { headerBlock, body } = splitRaw(raw);
  // Collapse any CRLF to LF, then promote every LF to CRLF — handles bare-LF and
  // mixed endings without doubling existing CRLFs.
  const headers = headerBlock.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
  return body === undefined ? headers : headers + "\r\n\r\n" + body;
}

export function applyRawEdits(raw: string, edits: RawEdits): string {
  for (const rep of edits.replacements) {
    const [from, to] = rep.split(":::");
    if (from && to !== undefined) raw = raw.replaceAll(from, to);
  }

  // Header/body boundary = the FIRST blank line (CRLF or LF, whichever comes first),
  // and the line ending is derived from the header block — never from body content,
  // so a body that contains \r\n\r\n (e.g. multipart) can't be mistaken for the split.
  const { headerBlock, body: splitBody, sep } = splitRaw(raw);
  let bodyPart = splitBody ?? "";
  const lineEnd = sep === "\r\n\r\n" ? "\r\n" : sep === "\n\n" ? "\n" : (raw.includes("\r\n") ? "\r\n" : "\n");
  let hasBody = sep !== undefined;

  const headerLines = headerBlock.split(lineEnd);
  let requestLine = headerLines[0];
  let headers = headerLines.slice(1);

  if (edits.method) {
    const spaceIdx = requestLine.indexOf(" ");
    if (spaceIdx > 0) requestLine = edits.method + requestLine.substring(spaceIdx);
  }

  if (edits.path) {
    const firstSpace = requestLine.indexOf(" ");
    const lastSpace = requestLine.lastIndexOf(" ");
    if (firstSpace > 0 && lastSpace > firstSpace) {
      requestLine = requestLine.substring(0, firstSpace + 1) + edits.path + requestLine.substring(lastSpace);
    }
  }

  for (const name of edits.removeHeaders) {
    headers = headers.filter(h => !h.toLowerCase().startsWith(name.toLowerCase() + ":"));
  }

  for (const header of edits.setHeaders) {
    const colonIdx = header.indexOf(":");
    if (colonIdx > 0) {
      const name = header.substring(0, colonIdx).trim();
      headers = headers.filter(h => !h.toLowerCase().startsWith(name.toLowerCase() + ":"));
      headers.push(header.trim());
    }
  }

  if (edits.body !== undefined) {
    bodyPart = edits.body;
    const clBytes = new TextEncoder().encode(bodyPart).length;
    headers = headers.filter(h => !h.toLowerCase().startsWith("content-length:"));
    headers.push(`Content-Length: ${clBytes}`);
    hasBody = true;
  }

  const head = [requestLine, ...headers].join(lineEnd);
  // Only re-attach a body section if the request actually had one (or one was set);
  // don't graft a spurious blank line + empty body onto a body-less request.
  return hasBody ? head + lineEnd + lineEnd + bodyPart : head;
}

type ReplayResult = {
  status: ReplayTask<typeof ReplaySessionKind.Http>["status"];
  error: string | undefined;
  entry: ReplayEntryHttp;
};

async function findSession(client: Client, idOrName: string): Promise<AnyReplaySession | undefined> {
  const byId = await client.replay.session.get(idOrName).catch(() => undefined);
  if (byId) return byId;

  let after: string | undefined;
  while (true) {
    const page = after
      ? await client.replay.session.list().after(after).first(100)
      : await client.replay.session.list().first(100);

    for (const edge of page.edges) {
      if (edge.node.name === idOrName) return edge.node;
    }

    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }

  return undefined;
}

/** Resolve a session by id or name, exiting if it does not exist. */
async function requireSession(client: Client, idOrName: string): Promise<AnyReplaySession> {
  const session = await findSession(client, idOrName);
  if (!session) {
    console.error(`Replay session "${idOrName}" not found`);
    process.exit(1);
  }
  return session;
}

/** Resolve an HTTP session by id or name, exiting if it does not exist or is of another kind. */
async function requireHttpSession(client: Client, idOrName: string): Promise<ReplaySessionHttp> {
  const session = await requireSession(client, idOrName);
  if (session.kind !== ReplaySessionKind.Http) {
    console.error(`Replay session "${idOrName}" is not an HTTP session`);
    process.exit(1);
  }
  return session;
}

/**
 * Resolve a collection by id OR name to its id. Collections are referred to by
 * name in this workflow, so `--collection "My Collection"` is the norm. Returns
 * undefined if no collection matches (callers should error and tell the user to
 * create it explicitly — collection names are mandatory and never auto-created).
 */
async function findCollectionId(client: Client, idOrName: string): Promise<string | undefined> {
  let after: string | undefined;
  while (true) {
    const page = after
      ? await client.replay.collection.list().after(after).first(100)
      : await client.replay.collection.list().first(100);

    for (const edge of page.edges) {
      if (edge.node.id === idOrName || edge.node.name === idOrName) return edge.node.id;
    }

    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return undefined;
}

/** Resolve a --collection ref to an id, exiting with guidance if it doesn't exist. */
async function requireCollection(client: Client, ref: string): Promise<string> {
  const id = await findCollectionId(client, ref);
  if (!id) {
    console.error(`Collection "${ref}" not found.`);
    console.error(`List collections:  npx tsx caido-client.ts collections`);
    console.error(`Create it (name is mandatory):  npx tsx caido-client.ts create-collection "${ref}"`);
    process.exit(1);
  }
  return id;
}

async function optionalCollection(client: Client, ref: string | undefined): Promise<string | undefined> {
  return ref ? requireCollection(client, ref) : undefined;
}

/** Create a named HTTP session from a request in the HTTP history or a raw request. */
async function createHttpSession(
  client: Client,
  request: ReplayRequestSource,
  name: string,
  collectionRef: string | undefined,
): Promise<ReplaySessionHttp> {
  const collectionId = await optionalCollection(client, collectionRef);
  const session = await client.replay.session.create({ kind: ReplaySessionKind.Http, request, collectionId });
  await client.replay.session.rename(session.id, name);
  return session;
}

/** Apply a NameChange to a just-touched session, returning the effective name. */
async function applyNameChange(client: Client, session: ReplaySessionHttp, change: NameChange): Promise<string> {
  if (change.kind === "keep") return session.name;
  await client.replay.session.rename(session.id, change.name);
  return change.name;
}

/** Send through a session and wait for the entry, keeping the task outcome. */
async function sendHttp(session: ReplaySessionHttp, request?: ReplayHttpRequestInput): Promise<ReplayResult> {
  const task = await session.start(request);
  const entry = await task.wait();
  return { status: task.status, error: task.error, entry };
}

function buildReplayOutput(sessionId: string, result: ReplayResult, opts: OutputOpts, modifiedRaw?: string) {
  const { entry } = result;
  const output: Record<string, unknown> = {
    sessionId,
    status: result.status,
    error: result.error,
    entryId: entry.id,
    requestId: entry.request?.id,
  };

  if (modifiedRaw !== undefined && !opts.noRequest) {
    output.modifiedRequest = formatHttpRaw(modifiedRaw, opts);
  }

  if (entry.response) {
    output.response = {
      statusCode: entry.response.statusCode,
      roundtrip: entry.response.roundtripTime,
      length: entry.response.length,
      ...(entry.response.raw ? { raw: formatHttpRaw(decodeRaw(entry.response.raw), opts) } : {}),
    };
  }

  return output;
}

async function requireHistoryRequest(client: Client, requestId: string) {
  const original = await client.request.get(requestId, { raw: true });
  if (!original) {
    console.error(`Request ${requestId} not found`);
    process.exit(1);
  }
  return original.request;
}

// -- Replay --

export async function cmdReplay(
  requestId: string,
  rawOverride: string | undefined,
  name: string,
  opts: OutputOpts,
  overrides?: ConnectionOverrides,
  collectionRef?: string,
) {
  const client = await getClient();
  const original = await requireHistoryRequest(client, requestId);

  // A user-supplied raw override is normalized to CRLF header endings.
  const raw = rawOverride ? ensureHeaderCrlf(await resolveRaw(rawOverride)) : decodeRaw(original.raw);
  if (!raw) {
    console.error("No raw data for this request");
    process.exit(1);
  }

  const session = await createHttpSession(client, { requestId }, name, collectionRef);
  const connection = buildConnection(original.host, original.port, original.isTls, overrides);
  const result = await sendHttp(session, { raw, connection });
  console.log(JSON.stringify({ sessionName: name, ...buildReplayOutput(session.id, result, opts) }, null, 2));
}

export async function cmdSendRaw(
  host: string,
  port: number,
  tls: boolean,
  raw: string,
  name: string,
  opts: OutputOpts,
  overrides?: ConnectionOverrides,
  collectionRef?: string,
) {
  const client = await getClient();
  // A session built from scratch must never carry bare-LF header endings.
  const request = {
    raw: ensureHeaderCrlf(await resolveRaw(raw)),
    connection: buildConnection(host, port, tls, overrides),
  };

  const session = await createHttpSession(client, request, name, collectionRef);
  const result = await sendHttp(session);
  console.log(JSON.stringify({ sessionName: name, ...buildReplayOutput(session.id, result, opts) }, null, 2));
}

// -- Edit --

export type EditTarget =
  | { kind: "new"; name: string; collectionRef?: string }
  | { kind: "session"; ref: string; nameChange: NameChange };

export async function cmdEdit(
  requestId: string,
  edits: RawEdits,
  target: EditTarget,
  opts: OutputOpts,
  overrides?: ConnectionOverrides,
) {
  const client = await getClient();
  const original = await requireHistoryRequest(client, requestId);

  const raw = decodeRaw(original.raw);
  if (!raw) {
    console.error("No raw data for this request");
    process.exit(1);
  }

  const modifiedRaw = applyRawEdits(raw, edits);

  let session: ReplaySessionHttp;
  let sessionName: string;
  if (target.kind === "new") {
    session = await createHttpSession(client, { requestId }, target.name, target.collectionRef);
    sessionName = target.name;
  } else {
    session = await requireHttpSession(client, target.ref);
    sessionName = await applyNameChange(client, session, target.nameChange);
  }

  const connection = buildConnection(original.host, original.port, original.isTls, overrides);
  const result = await sendHttp(session, { raw: modifiedRaw, connection });
  console.log(JSON.stringify({ sessionName, ...buildReplayOutput(session.id, result, opts, modifiedRaw) }, null, 2));
}

async function getActiveEntry(client: Client, session: ReplaySessionHttp): Promise<ReplayEntryHttp | undefined> {
  if (!session.activeEntryId) return undefined;
  return client.replay.entry.get(session.activeEntryId, ReplaySessionKind.Http);
}

export async function cmdGetSession(sessionIdOrName: string, opts: OutputOpts) {
  const client = await getClient();
  const session = await requireHttpSession(client, sessionIdOrName);
  const activeEntry = await getActiveEntry(client, session);

  console.log(JSON.stringify({
    id: session.id,
    name: session.name,
    collectionId: session.collectionId,
    activeEntryId: session.activeEntryId,
    ...(activeEntry ? { activeEntry: formatReplayEntry(activeEntry, opts, true) } : {}),
  }, null, 2));
}

export async function cmdReplayEntries(
  sessionIdOrName: string,
  limit: number,
  opts: OutputOpts,
  includeRaw: boolean,
) {
  const client = await getClient();
  const session = await requireHttpSession(client, sessionIdOrName);

  const connection = await session.entries().includeRaw(includeRaw).first(limit);
  const results = connection.edges.map((edge) => formatReplayEntry(edge.node, opts, includeRaw));

  console.log(JSON.stringify({
    sessionId: session.id,
    sessionName: session.name,
    activeEntryId: session.activeEntryId,
    results,
    count: results.length,
  }, null, 2));
}

export async function cmdEditSession(
  sessionIdOrName: string,
  edits: RawEdits,
  nameChange: NameChange,
  opts: OutputOpts,
  overrides?: ConnectionOverrides,
) {
  const client = await getClient();
  const session = await requireHttpSession(client, sessionIdOrName);

  const entry = await getActiveEntry(client, session);
  if (!entry) {
    console.error(`Session ${session.id} has no active entry`);
    process.exit(1);
  }

  const raw = decodeRaw(entry.raw);
  if (!raw) {
    console.error(`No raw data for the active entry ${entry.id}`);
    process.exit(1);
  }

  const modifiedRaw = applyRawEdits(raw, edits);
  const connection = buildConnection(entry.connection.host, entry.connection.port, entry.connection.isTLS, overrides);

  const result = await sendHttp(session, { raw: modifiedRaw, connection });
  const sessionName = await applyNameChange(client, session, nameChange);
  console.log(JSON.stringify({ sessionName, ...buildReplayOutput(session.id, result, opts, modifiedRaw) }, null, 2));
}

function formatReplayEntry(entry: ReplayEntryHttp, opts: OutputOpts, includeRaw: boolean) {
  const { connection, request, response } = entry;
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    createdAt: entry.createdAt,
    error: entry.error,
    connection: {
      host: connection.host,
      port: connection.port,
      isTLS: connection.isTLS,
      ...(connection.SNI ? { SNI: connection.SNI } : {}),
    },
    ...(includeRaw && entry.raw ? { raw: formatHttpRaw(decodeRaw(entry.raw), opts) } : {}),
    ...(request ? {
      request: {
        id: request.id,
        method: request.method,
        host: request.host,
        port: request.port,
        path: request.path,
        query: request.query || undefined,
        isTls: request.isTls,
        ...(includeRaw && request.raw ? { raw: formatHttpRaw(decodeRaw(request.raw), opts) } : {}),
      },
    } : {}),
    ...(response ? {
      response: {
        statusCode: response.statusCode,
        roundtrip: response.roundtripTime,
        length: response.length,
        ...(includeRaw && response.raw ? { raw: formatHttpRaw(decodeRaw(response.raw), opts) } : {}),
      },
    } : {}),
  };
}

// -- Pagination helper --

type Page<T> = {
  edges: Array<{ node: T }>;
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
};

async function paginateSdkList<T, R>(
  fetchPage: (after: string | undefined, want: number) => PromiseLike<Page<T>>,
  mapNode: (node: T) => R,
  limit?: number,
): Promise<{ results: R[]; truncated: boolean }> {
  const cap = limit && limit > 0 ? limit : 2000;
  const results: R[] = [];
  let after: string | undefined;
  let truncated = false;
  while (results.length < cap) {
    const want = Math.min(100, cap - results.length);
    const page = await fetchPage(after, want);
    for (const e of page.edges) results.push(mapNode(e.node));
    if (!page.pageInfo.hasNextPage) break;
    if (results.length >= cap) { truncated = true; break; }
    after = page.pageInfo.endCursor ?? undefined;
  }
  return { results, truncated };
}

// -- Sessions --

export async function cmdReplaySessions(limit?: number) {
  const client = await getClient();
  // Sessions can't be sorted (SDK exposes no order field), so a single page can hide
  // recently-created sessions on later pages. Paginate fully (capped) by default.
  const { results, truncated } = await paginateSdkList(
    (after, want) => after
      ? client.replay.session.list().after(after).first(want)
      : client.replay.session.list().first(want),
    (n) => ({ id: n.id, name: n.name, kind: n.kind, collectionId: n.collectionId, activeEntryId: n.activeEntryId }),
    limit,
  );
  console.log(JSON.stringify({ results, count: results.length, ...(truncated ? { truncated: true } : {}) }, null, 2));
}

export async function cmdCreateSession(requestId: string, name: string, collectionRef?: string) {
  const client = await getClient();
  const session = await createHttpSession(client, { requestId }, name, collectionRef);
  console.log(JSON.stringify({ id: session.id, name, collectionId: session.collectionId }, null, 2));
}

export async function cmdRenameSession(sessionRef: string, name: string) {
  const client = await getClient();
  const session = await requireSession(client, sessionRef);
  await client.replay.session.rename(session.id, name);
  console.log(JSON.stringify({ id: session.id, name, renamed: true }, null, 2));
}

export async function cmdMoveSession(sessionRef: string, collectionRef: string) {
  const client = await getClient();
  const session = await requireSession(client, sessionRef);
  const collectionId = await requireCollection(client, collectionRef);
  const moved = await client.replay.session.move(session.id, collectionId);
  console.log(JSON.stringify({
    id: moved.id,
    name: moved.name,
    collectionId: moved.collectionId,
    moved: true,
  }, null, 2));
}

export async function cmdDeleteSessions(ids: string[]) {
  const client = await getClient();
  await client.replay.session.delete(ids);
  console.log(JSON.stringify({ deleted: ids }, null, 2));
}

// -- Collections --

export async function cmdReplayCollections(limit?: number) {
  const client = await getClient();
  const { results, truncated } = await paginateSdkList(
    (after, want) => after
      ? client.replay.collection.list().after(after).first(want)
      : client.replay.collection.list().first(want),
    (n) => ({ id: n.id, name: n.name }),
    limit,
  );
  console.log(JSON.stringify({ results, count: results.length, ...(truncated ? { truncated: true } : {}) }, null, 2));
}

export async function cmdCreateCollection(name: string) {
  const client = await getClient();
  const collection = await client.replay.collection.create({ name });
  console.log(JSON.stringify({ id: collection.id, name: collection.name }, null, 2));
}

export async function cmdRenameCollection(collectionRef: string, name: string) {
  const client = await getClient();
  const collectionId = await requireCollection(client, collectionRef);
  await client.replay.collection.rename(collectionId, name);
  console.log(JSON.stringify({ id: collectionId, name, renamed: true }, null, 2));
}

export async function cmdDeleteCollection(collectionRef: string) {
  const client = await getClient();
  const collectionId = await requireCollection(client, collectionRef);
  await client.replay.collection.delete(collectionId);
  console.log(JSON.stringify({ deleted: collectionId }, null, 2));
}

// -- Automate / Fuzz --

export async function cmdCreateAutomateSession(requestId: string) {
  const client = await getClient();
  const result = await client.graphql.mutation(CREATE_AUTOMATE_SESSION, {
    input: { requestSource: { id: requestId } },
  });
  console.log(JSON.stringify((result as any).createAutomateSession.session, null, 2));
}

export async function cmdFuzz(sessionId: string, payloads: string[]) {
  const client = await getClient();

  const check = await client.graphql.query(GET_AUTOMATE_SESSION, { id: sessionId });
  const session = (check as any).automateSession;
  if (!session) {
    console.error(`Automate session ${sessionId} not found`);
    process.exit(1);
  }

  console.log(JSON.stringify({
    note: "Starting automate task with existing session settings. Configure payloads in Caido UI.",
    sessionId,
  }, null, 2));

  const startResult = await client.graphql.mutation(START_AUTOMATE_TASK, { automateSessionId: sessionId });
  const task = (startResult as any).startAutomateTask.automateTask;

  console.log(JSON.stringify({
    sessionId,
    taskId: task.id,
    status: "started",
  }, null, 2));
}
