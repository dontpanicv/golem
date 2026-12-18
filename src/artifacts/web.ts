import type { Handler, Route, RouteInput } from "../app/http.ts";
import { json, onShareHost } from "../app/http.ts";
import { html, readText, redirect, rejectCrossOrigin } from "../app/web.ts";
import { currentUser } from "../platform/auth.ts";
import { HttpError, notFound } from "../platform/errors.ts";
import type { Viewer } from "./artifacts.ts";
import { CONTENT_POLICY } from "./artifacts.ts";
import { artifactPage } from "./pages.ts";

const VISITOR_COOKIE = "golem-visitor";
/** The largest runtime call: a 64 KB value with its key, and room for JSON escapes. */
const MAX_CALL = 200_000;
/**
 * The artifact's HTML runs in a sandbox without `allow-same-origin`, so it never runs as this site: it cannot read
 * Golem's cookies or call Golem. The wrapper page's frame asks for the same sandbox.
 */
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
/** A client that misses this many artifact links in a window waits, so that it cannot try names one by one. */
const MAX_MISSES = 20;
const MISS_WINDOW = 10 * 60_000;
/** The clients the limiter keeps; past this, the oldest go first. */
const MAX_CLIENTS = 10_000;
const misses = new Map<string, { count: number; until: number }>();

/** The page of an artifact link: the artifact in a sandboxed frame. */
const linkPage: Handler = async (input) => {
  try {
    const { viewer, artifact } = await openFor(input);
    const response = html(artifactPage(artifact));
    return viewer.user || viewer.token
      ? response
      : withVisitorCookie(input, response);
  } catch (error) {
    return pageError(
      error,
      onShareHost(input) ? null : `/login?next=/a/${input.params.artifact}`
    );
  }
};

/** The artifact's HTML with its runtime, which runs without Golem's origin. */
const linkContent: Handler = async (input) => {
  try {
    const { artifact } = await openFor(input);
    return new Response(input.app.artifacts.content(artifact.id), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `${SANDBOX}; ${CONTENT_POLICY}`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    return pageError(error, null);
  }
};

/** A call of the artifact's `golem` runtime, from the link's page on the same host. */
const linkCall: Handler = async (input) => {
  if (onShareHost(input)) {
    const origin = input.request.headers.get("origin");
    if (origin && origin !== input.app.config.shareUrl) {
      throw new HttpError(403, "Cross-site request");
    }
  } else {
    rejectCrossOrigin(input);
  }
  const { op, args } = await readCall(input.request);
  const { viewer, artifact } = await openFor(input);
  return json({
    result: input.app.artifacts.call(artifact.id, viewer, op, args),
  });
};

const SHARE = { share: true } as const;

/**
 * The link of an artifact, which anyone may open when it is public, and the runtime its page calls: `/a/<name>` on
 * Golem's own address, and `/<name>` on the public host of `share_url`. The web app's Artifacts panel shows the page
 * in a frame, and changes and deletes the artifact through the JSON API.
 */
export const artifactWebRoutes: readonly Route[] = [
  ["GET", "/a/:artifact", linkPage],
  ["GET", "/a/:artifact/content", linkContent],
  ["POST", "/a/:artifact/rpc", linkCall],
  ["GET", "/:artifact", linkPage, SHARE],
  ["GET", "/:artifact/content", linkContent, SHARE],
  ["POST", "/:artifact/rpc", linkCall, SHARE],
];

/**
 * The artifact in the path, for the request's viewer. The public host has only public artifacts. Counts the
 * client's misses, and refuses it after too many.
 */
async function openFor(input: RouteInput) {
  const share = onShareHost(input);
  // On the public host the client is the address Cloudflare saw; otherwise the address the proxy (Caddy) adds, which
  // only a Golem that listens on 127.0.0.1 behind it can trust.
  const client = clientKey(
    (share
      ? input.request.headers.get("cf-connecting-ip")
      : input.request.headers
          .get("x-forwarded-for")
          ?.split(",")
          .at(-1)
          ?.trim()) ?? "direct"
  );
  const now = Date.now();
  const missed = misses.get(client);
  const current =
    missed && missed.until > now
      ? missed
      : { count: 0, until: now + MISS_WINDOW };
  if (current.count >= MAX_MISSES) {
    throw new HttpError(
      429,
      "Too many links that do not exist; try again later"
    );
  }
  const viewer = await viewerOf(input);
  try {
    const artifact = input.app.artifacts.open(input.params.artifact!, viewer);
    if (share && artifact.visibility !== "public") {
      throw notFound();
    }
    return { viewer, artifact };
  } catch (error) {
    // A members artifact tells a signed-out client that the name exists, so it counts as a miss too.
    if (
      error instanceof HttpError &&
      (error.status === 404 || error.status === 401)
    ) {
      current.count += 1;
      if (!misses.has(client) && misses.size >= MAX_CLIENTS) {
        evictClients(now);
      }
      misses.set(client, current);
      // The public host does not tell a members artifact from a missing one.
      if (error.status === 404 || share) {
        throw notFound();
      }
    }
    throw error;
  }
}

/**
 * The key of a client address for the limiter. An IPv6 client gets a /48 network, and can pick any address in it,
 * so the network is the key; an IPv4 address is its own key.
 */
export function clientKey(address: string): string {
  const ip = address.split("%")[0]!.toLowerCase();
  const ipv4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (!ip.includes(":") || ipv4) {
    return ipv4?.[1] ?? ip;
  }
  const [head = "", tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [
    ...left,
    ...new Array(Math.max(0, 8 - left.length - right.length)).fill("0"),
    ...right,
  ];
  return `${groups
    .slice(0, 3)
    .map((group) => group.replace(/^0+(?=.)/, ""))
    .join(":")}::/48`;
}

/** Drops the clients whose window ended, then the oldest, until there is room for one more. */
function evictClients(now: number): void {
  for (const [client, missed] of misses) {
    if (missed.until <= now) {
      misses.delete(client);
    }
  }
  for (const client of misses.keys()) {
    if (misses.size < MAX_CLIENTS) {
      break;
    }
    misses.delete(client);
  }
}

/** A signed-in person, or a public visitor with the token of their browser. */
async function viewerOf({ app, request }: RouteInput): Promise<Viewer> {
  const user = await currentUser(app.auth, request, app.config.allowedEmails);
  if (user) {
    return { user };
  }
  const token = new Bun.CookieMap(request.headers.get("cookie") ?? "").get(
    VISITOR_COOKIE
  );
  return token ? { token } : {};
}

/** Gives a public visitor a token, which their calls send back; the runtime keeps their data under its hash. */
function withVisitorCookie(input: RouteInput, response: Response): Response {
  const share = onShareHost(input);
  const { baseUrl, shareUrl } = input.app.config;
  const cookie = new Bun.Cookie(
    VISITOR_COOKIE,
    crypto.getRandomValues(Buffer.alloc(24)).toString("base64url"),
    {
      // The public host serves only artifacts, at its root.
      path: share ? "/" : "/a/",
      httpOnly: true,
      sameSite: "lax",
      secure: ((share ? shareUrl : null) ?? baseUrl).startsWith("https:"),
      maxAge: 60 * 60 * 24 * 365 * 2,
    }
  );
  response.headers.append("set-cookie", cookie.serialize());
  return response;
}

/** A signed-out person signs in for a members artifact; others see not found. */
function pageError(error: unknown, signIn: string | null): Response {
  if (error instanceof HttpError && error.status === 401 && signIn) {
    return redirect(signIn);
  }
  if (error instanceof HttpError && [401, 404].includes(error.status)) {
    return new Response("Not found", { status: 404 });
  }
  if (error instanceof HttpError && error.status === 429) {
    return new Response(error.message, { status: 429 });
  }
  throw error;
}

async function readCall(
  request: Request
): Promise<{ op: unknown; args: unknown }> {
  const text = await readText(request, 1024 ** 2);
  if (text.length > MAX_CALL) {
    throw new HttpError(413, "The call is too large");
  }
  const body = await Promise.resolve()
    .then(() => JSON.parse(text))
    .catch(() => null);
  if (typeof body !== "object" || body === null) {
    throw new HttpError(400, "Send a JSON object");
  }
  return body;
}
