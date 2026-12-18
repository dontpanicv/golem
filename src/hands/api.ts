import { api } from "../app/api.ts";
import type { Route } from "../app/http.ts";
import { json } from "../app/http.ts";
import { readText } from "../app/web.ts";

/**
 * The machines that a person sees in the workspace, the shared ones and their own, which they share or remove. Then
 * the endpoints a machine pairs with (hands/docs/pairing.md).
 */
export const handsApiRoutes: readonly Route[] = [
  [
    "GET",
    "/api/v1/workspaces/:workspace/machines",
    api(async ({ app, user, params }) =>
      json({
        machines: app.hands.machines(params.workspace!, user),
        pairing: app.hands.pairing(params.workspace!, user),
      })
    ),
  ],
  [
    "POST",
    "/api/v1/workspaces/:workspace/machines/pairing",
    api(async ({ app, user, params }) =>
      json(await app.hands.startPairing(params.workspace!, user))
    ),
  ],
  [
    "PUT",
    "/api/v1/workspaces/:workspace/machines/:machine",
    api(async ({ app, user, params, body }) =>
      json(
        app.hands.setShared(
          params.workspace!,
          user,
          params.machine!,
          body.shared === true
        )
      )
    ),
  ],
  [
    "DELETE",
    "/api/v1/workspaces/:workspace/machines/:machine",
    api(async ({ app, user, params }) => {
      app.hands.removeMachine(params.workspace!, user, params.machine!);
      return new Response(null, { status: 204 });
    }),
  ],
  // The machine itself calls these, without an account: the pairing code is the credential.
  [
    "GET",
    "/hands/:code",
    async ({ app, params }) =>
      new Response(await app.hands.installScript(params.code!), {
        headers: { "content-type": "text/x-shellscript; charset=utf-8" },
      }),
  ],
  [
    "GET",
    "/hands/:code/:binary",
    async ({ app, params }) => {
      const file = app.hands.binary(params.code!, params.binary!);
      return (await file.exists())
        ? new Response(file)
        : new Response("Not found", { status: 404 });
    },
  ],
  [
    "POST",
    "/hands/:code/pair",
    async ({ app, params, request }) => {
      // Anyone may call this route, so it reads only a small body.
      const text = await readText(request, 64 * 1024);
      const body = await Promise.resolve()
        .then(() => JSON.parse(text))
        .catch(() => null);
      return json(app.hands.pair(params.code!, body));
    },
  ],
];
