import { HttpError } from "../platform/errors.ts";
import type { AuthedInput, Handler } from "./http.ts";
import { clientJson, json, signedIn } from "./http.ts";
import { readForm, readText, rejectCrossOrigin } from "./web.ts";

/** The largest JSON body; files come as `multipart/form-data`. */
const MAX_JSON = 1024 ** 2;

export type ApiInput = AuthedInput & {
  readonly body: Record<string, unknown>;
  /** The files of a `multipart/form-data` request, whose text fields are `body`. */
  readonly files: readonly File[];
};

/** A JSON route for a signed-in person: the iOS app with its bearer token, or the web app with its session cookie. */
export function api(handler: (input: ApiInput) => Promise<Response>): Handler {
  return signedIn(
    async (input) => {
      rejectCrossOrigin(input);
      const { method, headers } = input.request;
      if (headers.get("content-type")?.startsWith("multipart/form-data")) {
        const { fields, files } = await readForm(input.request);
        return handler({ ...input, body: fields, files });
      }
      const body =
        method === "GET" || method === "DELETE"
          ? {}
          : await readBody(input.request);
      return handler({ ...input, body, files: [] });
    },
    () => json({ error: "Sign in first" }, 401)
  );
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await readText(request, MAX_JSON);
  if (!text.trim()) {
    return {};
  }
  const body = await Promise.resolve()
    .then(() => JSON.parse(text))
    .catch(() => undefined);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "Send a JSON object");
  }
  return body as Record<string, unknown>;
}

/** How fast a stream of states sends at most, so that one chat cannot fill the line that everyone shares. */
const STATE_BYTES_PER_MS = 512;

/**
 * A server-sent events response that runs until the client disconnects, or until `recheck` throws before an event or
 * a ping, as when the person is no longer a member. With `keep` "latest" each event is a whole state, so a slow client
 * gets only the newest one; "every" sends them all.
 */
export function eventStream(
  start: (
    send: (event: string, data: unknown) => void
  ) => Promise<() => Promise<void>>,
  recheck: () => unknown,
  keep: "latest" | "every"
): Response {
  const encoder = new TextEncoder();
  let stop: (() => Promise<void>) | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let rest: ReturnType<typeof setTimeout> | undefined;
  let flush: () => void = () => undefined;
  // A watcher can still send while its stop runs, after the client has gone.
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const allowed = () => {
        try {
          recheck();
          return true;
        } catch {
          cancelled = true;
          clearInterval(ping);
          clearTimeout(rest);
          controller.close();
          stop?.().catch(() => undefined);
          return false;
        }
      };
      const waiting: { event: string; data: unknown }[] = [];
      // Sends what waits once the client took what it got before.
      flush = () => {
        while (
          !(cancelled || rest) &&
          waiting.length > 0 &&
          controller.desiredSize! > 0 &&
          allowed()
        ) {
          const { event, data } = waiting.shift()!;
          const bytes = encoder.encode(
            `event: ${event}\ndata: ${clientJson(data)}\n\n`
          );
          controller.enqueue(bytes);
          if (keep === "latest") {
            rest = setTimeout(() => {
              rest = undefined;
              flush();
            }, bytes.length / STATE_BYTES_PER_MS);
          }
        }
      };
      const send = (event: string, data: unknown) => {
        if (keep === "latest") {
          waiting.length = 0;
        }
        waiting.push({ event, data });
        flush();
      };
      const stopping = await start(send);
      if (cancelled) {
        // The client went before the watcher started, so nothing else stops it.
        await stopping();
        return;
      }
      stop = stopping;
      // Comments keep proxies and idle timers from closing a quiet stream.
      ping = setInterval(() => {
        // A client that still has something to read needs no ping.
        if (allowed() && controller.desiredSize! > 0) {
          controller.enqueue(encoder.encode(": ping\n\n"));
        }
      }, 15_000);
    },
    pull() {
      flush();
    },
    async cancel() {
      cancelled = true;
      clearInterval(ping);
      clearTimeout(rest);
      await stop?.();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
}
