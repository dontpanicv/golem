import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, exists } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import type { TestApp } from "../../test/harness.ts";
import { startTestApp } from "../../test/harness.ts";
import type { User } from "../platform/auth.ts";
import { Secrets } from "../platform/secrets.ts";
import type { Connector, SourceRead } from "./integrations.ts";
import { Integrations } from "./integrations.ts";
import { whatsAppConnector } from "./whatsapp.ts";

let golem: TestApp;
let alice: User;
/** A member who is not the server's owner. */
let notOwner: User;
let workspaceId: string;
/** A sign-in server and an MCP server's address, as Rohlík's are, on a local port. */
let signInServer: ReturnType<typeof Bun.serve>;
/** What the sign-in server's token endpoint got. */
const tokenRequests: URLSearchParams[] = [];
/** The access token that each MCP connection had. */
const connectedWith: (string | undefined)[] = [];
const changes: string[] = [];
let integrations: Integrations;

beforeAll(async () => {
  golem = await startTestApp();
  await golem.signIn("Alice", "alice@example.com");
  const { internalAdapter } = await golem.app.auth.$context;
  const { user } = (await internalAdapter.findUserByEmail(
    "alice@example.com"
  ))!;
  alice = { id: user.id, name: user.name, email: user.email };
  workspaceId = (await golem.app.workspaces.create(alice, "Family")).id;
  await golem.signIn("Eve", "eve@example.com");
  const eve = (await internalAdapter.findUserByEmail("eve@example.com"))!;
  notOwner = { id: eve.user.id, name: eve.user.name, email: eve.user.email };
  await golem.app.workspaces.addMember(workspaceId, alice, notOwner.email);
  signInServer = Bun.serve({ port: 0, fetch: signIn });
  const shop: Connector = {
    id: "shop",
    name: "Shop",
    description: "Groceries.",
    secretLabel: null,
    tools: [],
    mcp: [new URL("/mcp", signInServer.url).href],
  };
  integrations = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [shop],
      changed: (id) => changes.push(id),
      transport: (_url, provider) => {
        const [client, server] = InMemoryTransport.createLinkedPair();
        connectedWith.push(
          (provider.tokens() as { access_token: string } | undefined)
            ?.access_token
        );
        shopServer().connect(server);
        return client;
      },
    }
  );
});
afterAll(async () => {
  await integrations.close();
  signInServer.stop();
  await golem.close();
});

/** The OAuth metadata, client registration, and tokens of a sign-in server. */
async function signIn(request: Request): Promise<Response> {
  const { origin, pathname } = new URL(request.url);
  if (pathname === "/.well-known/oauth-protected-resource/mcp") {
    return Response.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
    });
  }
  if (pathname === "/.well-known/oauth-authorization-server") {
    return Response.json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (pathname === "/register") {
    return Response.json(
      { ...((await request.json()) as object), client_id: "golem-client" },
      { status: 201 }
    );
  }
  if (pathname === "/oauth2/token") {
    tokenRequests.push(new URLSearchParams(await request.text()));
    // Netatmo's answer: `scope` is a list, and there is no `token_type`.
    return Response.json({
      access_token: "access-station",
      refresh_token: "refresh-station",
      scope: ["read_station"],
      expires_in: 10_800,
      expire_in: 10_800,
    });
  }
  if (pathname === "/token") {
    const parameters = new URLSearchParams(await request.text());
    tokenRequests.push(parameters);
    // Golem's own client signs in to Google, whose token names the account.
    const owned =
      parameters.has("client_secret") || request.headers.has("authorization");
    if (parameters.get("grant_type") === "refresh_token") {
      return Response.json({
        access_token: "access-refreshed",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return Response.json({
      access_token:
        parameters.get("code") === "code-own" ? "access-own" : "access-1",
      token_type: "Bearer",
      refresh_token: "refresh-1",
      ...(owned
        ? {
            id_token: `x.${btoa(JSON.stringify({ email: "anna@work.example" }))}.x`,
          }
        : {}),
    });
  }
  return new Response("Not found", { status: 404 });
}

/** An MCP server with a tool that returns a value, one that returns text, and one that fails. */
function shopServer(): Server {
  const server = new Server(
    { name: "shop", version: "1" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "search_products",
        description: "Find products by name",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        outputSchema: {
          type: "object",
          properties: { products: { type: "array" } },
        },
      },
      {
        name: "cart",
        description: "The cart",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "checkout",
        description: "Pay",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name === "search_products") {
      const products = [{ name: `${params.arguments?.query} 1 l` }];
      return {
        content: [{ type: "text", text: JSON.stringify({ products }) }],
        structuredContent: { products },
      };
    }
    if (params.name === "cart") {
      return { content: [{ type: "text", text: "The cart is empty." }] };
    }
    return {
      content: [{ type: "text", text: "Paying is not possible." }],
      isError: true,
    };
  });
  return server;
}

test("people connect an MCP server by signing in, and agents get its tools", async () => {
  expect(await integrations.tools(workspaceId)).toEqual([]);
  await expect(
    integrations.addCredential(workspaceId, alice, "shop", {
      label: "Shop",
      secret: "x",
    })
  ).rejects.toThrow("Connect it by signing in");

  const { url } = (await integrations.connect(workspaceId, alice, "shop")) as {
    url: string;
  };
  const page = new URL(url);
  expect(page.pathname).toBe("/authorize");
  expect(page.searchParams.get("client_id")).toBe("golem-client");
  expect(page.searchParams.get("redirect_uri")).toBe(
    "https://localhost/golem-sign-in"
  );
  expect(page.searchParams.get("resource")).toBe(`${page.origin}/mcp`);
  expect(page.searchParams.get("code_challenge_method")).toBe("S256");
  const state = page.searchParams.get("state")!;
  // The sign-in page ends at the loopback address, which the person pastes.
  const address = `https://localhost/golem-sign-in?code=code-1&state=${state}`;

  await expect(
    integrations.finishConnect(workspaceId, alice, "shop", "https://localhost/")
  ).rejects.toThrow("This is not the address of your sign-in");
  expect(
    await integrations.finishConnect(workspaceId, alice, "shop", address)
  ).toMatchObject({ label: "Shop", ownerName: "Alice" });
  expect(tokenRequests.at(-1)?.get("code")).toBe("code-1");
  expect(tokenRequests.at(-1)?.get("code_verifier")).toBeTruthy();
  expect(changes).toContain(workspaceId);
  await expect(
    integrations.finishConnect(workspaceId, alice, "shop", address)
  ).rejects.toThrow("This is not the address of your sign-in");
  const [shop] = integrations.list(workspaceId, alice);
  expect(shop).toMatchObject({ connect: "sign-in", secretLabel: null });
  expect(shop!.credentials).toMatchObject([
    { label: "Shop", ownerName: "Alice" },
  ]);

  const tools = await integrations.tools(workspaceId);
  expect(tools.map((tool) => tool.name)).toEqual([
    "shop_search_products",
    "shop_cart",
    "shop_checkout",
    "shop_accounts",
  ]);
  expect(connectedWith.at(-1)).toBe("access-1");
  const [search, cart, checkout] = tools;
  expect(search!.outputSchema).toBeDefined();
  const turn = { userId: alice.id };
  expect(await search!.execute({ query: "milk" }, turn)).toEqual({
    products: [{ name: "milk 1 l" }],
  });
  expect(await cart!.execute({}, turn)).toBe("The cart is empty.");
  await expect(checkout!.execute({}, turn)).rejects.toThrow(
    "Paying is not possible."
  );
  expect(integrations.namespaces()).toEqual([
    { name: "shop", prefix: "shop_", description: "Groceries." },
  ]);

  integrations.deleteCredential(workspaceId, alice, shop!.credentials[0]!.id);
  expect(await integrations.tools(workspaceId)).toEqual([]);
});

test("a shared sign-in lists an MCP server's tools, else a private one", async () => {
  const signInTo = async (code: string) => {
    const { url } = (await integrations.connect(
      workspaceId,
      alice,
      "shop"
    )) as {
      url: string;
    };
    const state = new URL(url).searchParams.get("state")!;
    return integrations.finishConnect(
      workspaceId,
      alice,
      "shop",
      `https://localhost/golem-sign-in?code=${code}&state=${state}`
    );
  };
  const shared = await signInTo("code-1");
  integrations.setShared(workspaceId, alice, shared.id, true);
  const own = await signInTo("code-own");
  await integrations.tools(workspaceId);
  expect(connectedWith.at(-1)).toBe("access-1");
  integrations.deleteCredential(workspaceId, alice, shared.id);
  await integrations.tools(workspaceId);
  expect(connectedWith.at(-1)).toBe("access-own");
  integrations.deleteCredential(workspaceId, alice, own.id);
});

test("a sign-in that did not finish adds nothing", async () => {
  const { url } = (await integrations.connect(workspaceId, alice, "shop")) as {
    url: string;
  };
  const state = new URL(url).searchParams.get("state")!;
  await expect(
    integrations.finishConnect(
      workspaceId,
      alice,
      "shop",
      `https://localhost/golem-sign-in?error=access_denied&state=${state}`
    )
  ).rejects.toThrow("The sign-in did not finish");
  expect(integrations.list(workspaceId, alice)[0]!.credentials).toEqual([]);
});

test("a turn uses its person's own credential, else a shared one, and only its owner shares or deletes it", async () => {
  await golem.signIn("Bob", "bob@example.com");
  const { internalAdapter } = await golem.app.auth.$context;
  const found = (await internalAdapter.findUserByEmail("bob@example.com"))!;
  const bob = {
    id: found.user.id,
    name: found.user.name,
    email: found.user.email,
  };
  await golem.app.workspaces.addMember(workspaceId, alice, bob.email);
  const reached: string[] = [];
  const notes = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "notes",
          name: "Notes",
          description: "Notes.",
          secretLabel: "Token",
          tools: [
            {
              name: "notes_token",
              description: "The token a call uses",
              parameters: Type.Object({}),
              execute: async (_args, secret) => secret,
            },
          ],
        },
      ],
      changed: (id) => reached.push(id),
    }
  );
  const token = async (userId: string | null) => {
    const [tool] = await notes.tools(workspaceId);
    return tool!.execute({}, { userId });
  };
  const family = await notes.addCredential(workspaceId, bob, "notes", {
    label: "Family",
    secret: "family",
  });
  expect(family).toMatchObject({ ownerId: bob.id, shared: false });
  const own = await notes.addCredential(workspaceId, alice, "notes", {
    label: "Mine",
    secret: "alice",
  });
  // Private: only Alice's turns use hers, and Bob's his.
  expect(await token(alice.id)).toBe("alice");
  expect(await token(bob.id)).toBe("family");
  await expect(token(null)).rejects.toThrow("Notes is not connected");
  expect(notes.list(workspaceId, alice)[0]!.credentials).toMatchObject([
    { label: "Mine" },
  ]);

  expect(() => notes.setShared(workspaceId, alice, family.id, true)).toThrow(
    "Not found"
  );
  expect(notes.setShared(workspaceId, bob, family.id, true)).toMatchObject({
    label: "Family",
    shared: true,
  });
  expect(reached).toEqual([workspaceId, workspaceId, workspaceId]);
  expect(await token(null)).toBe("family");
  expect(await token(alice.id)).toBe("alice");
  expect(notes.list(workspaceId, alice)[0]!.credentials).toMatchObject([
    { label: "Family", ownerName: "Bob", shared: true },
    { label: "Mine", shared: false },
  ]);
  expect(notes.list(workspaceId, bob)[0]!.credentials).toMatchObject([
    { label: "Family" },
  ]);

  expect(() => notes.deleteCredential(workspaceId, bob, own.id)).toThrow(
    "Not found"
  );
  expect(() => notes.deleteCredential(workspaceId, alice, family.id)).toThrow(
    "Not found"
  );
  notes.deleteCredential(workspaceId, alice, own.id);
  expect(await token(alice.id)).toBe("family");
  notes.deleteCredential(workspaceId, bob, family.id);
});

test("a tool that acts as a person asks its credential's owner every time, and only an agent in a chat can ask", async () => {
  const { internalAdapter } = await golem.app.auth.$context;
  const bobId = (await internalAdapter.findUserByEmail("bob@example.com"))!.user
    .id;
  const sent: string[] = [];
  const messenger = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "messenger",
          name: "Messenger",
          description: "Messages.",
          secretLabel: "Session",
          // The secret is made from what the person pastes, and names the credential.
          secretFrom: async (input) => {
            if (!input.startsWith("curl ")) {
              throw new Error("Paste a cURL command");
            }
            return { secret: `session of ${input}`, label: "Family chat" };
          },
          tools: [
            {
              name: "messenger_send",
              description: "Sends a message",
              parameters: Type.Object({ text: Type.String() }),
              approval: ({ text }) => `Send: ${text}`,
              execute: async ({ text }, secret) => {
                sent.push(`${secret}: ${text}`);
                return { sent: true };
              },
            },
          ],
        },
      ],
    }
  );
  expect(messenger.list(workspaceId, alice)[0]!.labeled).toBe(false);
  await expect(
    messenger.addCredential(workspaceId, alice, "messenger", {
      secret: "hello",
    })
  ).rejects.toThrow("Paste a cURL command");
  const chat = await messenger.addCredential(workspaceId, alice, "messenger", {
    secret: "curl x",
  });
  expect(chat).toMatchObject({ label: "Family chat" });
  messenger.setShared(workspaceId, alice, chat.id, true);

  const [send] = await messenger.tools(workspaceId);
  const asked: [string, string | null][] = [];
  // Bob's turn uses Alice's shared credential, so Alice allows it.
  await send!.execute(
    { text: "Hi" },
    {
      userId: bobId,
      approve: async (text, approverId) => {
        asked.push([text, approverId]);
      },
    }
  );
  await expect(
    send!.execute(
      { text: "Again" },
      {
        userId: bobId,
        approve: () => Promise.reject(new Error("Alice did not allow this.")),
      }
    )
  ).rejects.toThrow("Alice did not allow this.");
  // A routine's script cannot ask.
  await expect(
    send!.execute({ text: "From a script" }, { userId: bobId })
  ).rejects.toThrow("Only an agent in a chat can use messenger_send");
  expect(asked).toEqual([["Send: Hi", alice.id]]);
  expect(sent).toEqual(["session of curl x: Hi"]);
});

test("a secret of a connector with an address keeps its server's address", async () => {
  const home = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "home",
          name: "Home",
          description: "The home.",
          secretLabel: "Token",
          address: true,
          tools: [
            {
              name: "home_secret",
              description: "The secret a call gets",
              parameters: Type.Object({}),
              execute: async (_args, secret) => JSON.parse(secret),
            },
          ],
        },
      ],
    }
  );
  const add = (address?: string) =>
    home.addCredential(workspaceId, alice, "home", {
      label: "Home",
      secret: "token",
      ...(address === undefined ? {} : { address }),
    });
  await expect(add()).rejects.toThrow("Address is required");
  await expect(add("file:///etc")).rejects.toThrow("http:// or https://");
  await add("http://home.local:8123");
  expect(home.list(workspaceId, alice)[0]!.address).toBe(true);
  const [tool] = await home.tools(workspaceId);
  expect(await tool!.execute({}, { userId: alice.id })).toEqual({
    address: "http://home.local:8123/",
    secret: "token",
  });
});

test("a secret of a connector with an account keeps the account, which names the credential", async () => {
  const thermostat = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "thermostat",
          name: "Thermostat",
          description: "The heating.",
          secretLabel: "Password",
          username: "Email",
          tools: [
            {
              name: "thermostat_secret",
              description: "The secret a call gets",
              parameters: Type.Object({}),
              execute: async (_args, secret) => JSON.parse(secret),
            },
          ],
        },
      ],
    }
  );
  const add = (username?: string) =>
    thermostat.addCredential(workspaceId, alice, "thermostat", {
      secret: "pw",
      ...(username === undefined ? {} : { username }),
    });
  await expect(add()).rejects.toThrow("Email is required");
  expect((await add(" anna@example.com ")).label).toBe("anna@example.com");
  expect(thermostat.list(workspaceId, alice)[0]).toMatchObject({
    labeled: false,
    username: "Email",
  });
  const [tool] = await thermostat.tools(workspaceId);
  expect(await tool!.execute({}, { userId: alice.id })).toEqual({
    username: "anna@example.com",
    secret: "pw",
  });
});

test("a sign-in server that does not publish its endpoints signs in at the connector's own, and returns to its own address", async () => {
  const { origin } = new URL(signInServer.url);
  const station: Connector = {
    id: "station",
    name: "Station",
    description: "The weather.",
    secretLabel: null,
    oauth: `${origin}/station`,
    oauthEndpoints: {
      authorization: `${origin}/oauth2/authorize`,
      token: `${origin}/oauth2/token`,
    },
    registered: true,
    redirectUrl: "https://golem.example.com/golem-sign-in",
    tools: [],
  };
  const withOwner = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [station],
      owner: "alice@example.com",
    }
  );
  await withOwner.setClient(alice, "station", {
    clientId: "own-client",
    clientSecret: "shh",
  });
  const { url } = (await withOwner.connect(workspaceId, alice, "station")) as {
    url: string;
  };
  const page = new URL(url);
  expect(page.pathname).toBe("/oauth2/authorize");
  expect(page.searchParams.get("redirect_uri")).toBe(
    "https://golem.example.com/golem-sign-in"
  );
  const credential = await withOwner.finishConnect(
    workspaceId,
    alice,
    "station",
    `https://golem.example.com/golem-sign-in?code=code-4&state=${page.searchParams.get("state")}`
  );
  expect(credential.label).toBe("Station");
  expect(tokenRequests.at(-1)?.get("client_secret")).toBe("shh");
  expect(tokenRequests.at(-1)?.get("redirect_uri")).toBe(
    "https://golem.example.com/golem-sign-in"
  );
  withOwner.deleteCredential(workspaceId, alice, credential.id);
  await withOwner.close();
});

test("only the server's owner sets Golem's own client, and its MCP server hides the tools that send", async () => {
  const chat: Connector = {
    id: "chat",
    name: "Chat",
    description: "Messages.",
    secretLabel: null,
    tools: [],
    mcp: [new URL("/mcp", signInServer.url).href],
    registered: true,
    scope: "search chat:write",
    hiddenTools: ["checkout"],
  };
  const { database, workspaces } = golem.app;
  const withOwner = new Integrations(database, Secrets.forTests(), workspaces, {
    directory: join(golem.app.config.dataDirectory, "integrations"),
    catalog: [chat],
    owner: "Alice@example.com",
    transport: () => {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      shopServer().connect(serverSide);
      return clientSide;
    },
  });
  // Until the owner sets the client, only the owner sees the integration, and nobody can connect it.
  expect(withOwner.list(workspaceId, notOwner)).toEqual([]);
  expect(withOwner.list(workspaceId, alice)[0]!.client).toEqual({
    clientId: null,
    changeable: true,
  });
  await expect(withOwner.connect(workspaceId, alice, "chat")).rejects.toThrow(
    "The server's owner has not set the client of Chat"
  );
  await expect(
    withOwner.setClient(notOwner, "chat", { clientId: "x", clientSecret: "y" })
  ).rejects.toThrow("Only the server's owner sets the client");
  await withOwner.setClient(alice, "chat", {
    clientId: " own-client ",
    clientSecret: "shh",
  });
  expect(withOwner.list(workspaceId, notOwner)[0]!.client).toEqual({
    clientId: "own-client",
    changeable: false,
  });

  const { url } = (await withOwner.connect(workspaceId, alice, "chat")) as {
    url: string;
  };
  const page = new URL(url);
  expect(page.searchParams.get("client_id")).toBe("own-client");
  expect(page.searchParams.get("scope")).toBe("search chat:write");
  const credential = await withOwner.finishConnect(
    workspaceId,
    alice,
    "chat",
    `https://localhost/golem-sign-in?code=code-2&state=${page.searchParams.get("state")}`
  );
  expect(credential.label).toBe("anna@work.example");
  expect((await withOwner.tools(workspaceId)).map((tool) => tool.name)).toEqual(
    ["chat_search_products", "chat_cart", "chat_accounts"]
  );
  withOwner.deleteCredential(workspaceId, alice, credential.id);
  await withOwner.close();
});

test("people sign in to the MCP server at the address of their own machine, and agents get only its shown tools", async () => {
  const coding: Connector = {
    id: "coding",
    name: "Coding",
    description: "Coding agents.",
    secretLabel: null,
    address: true,
    tools: [],
    mcp: ["/mcp"],
    shownTools: ["cart"],
  };
  const connectedTo: string[] = [];
  const own = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [coding],
      transport: (server) => {
        connectedTo.push(server.href);
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        shopServer().connect(serverSide);
        return clientSide;
      },
    }
  );
  await expect(
    own.connect(workspaceId, alice, "coding", { address: "my-mac:3774" })
  ).rejects.toThrow("Address must start with http:// or https://");
  const machine = new URL(signInServer.url);
  const { url } = (await own.connect(workspaceId, alice, "coding", {
    address: `${machine.origin}/`,
  })) as { url: string };
  const page = new URL(url);
  expect(page.origin).toBe(machine.origin);
  expect(page.searchParams.get("resource")).toBe(`${machine.origin}/mcp`);
  const credential = await own.finishConnect(
    workspaceId,
    alice,
    "coding",
    `https://localhost/golem-sign-in?code=code-5&state=${page.searchParams.get("state")}`
  );
  expect(credential.label).toBe(machine.host);
  const tools = await own.tools(workspaceId);
  expect(tools.map((tool) => tool.name)).toEqual([
    "coding_cart",
    "coding_accounts",
  ]);
  expect(await tools[0]!.execute({}, { userId: alice.id })).toBe(
    "The cart is empty."
  );
  expect(connectedTo).toEqual([`${machine.origin}/mcp`]);
  own.deleteCredential(workspaceId, alice, credential.id);
  await own.close();
});

test("the own tools of a sign-in get a fresh access token, which the refresh token renews", async () => {
  const google: Connector = {
    id: "google",
    name: "Google",
    description: "Mail and calendars.",
    secretLabel: null,
    oauth: new URL(signInServer.url).origin,
    registered: true,
    scope: "openid email mail",
    authorizationParameters: { access_type: "offline" },
    tools: [
      {
        name: "google_token",
        description: "The access token that the call got.",
        parameters: Type.Object({}),
        execute: async (_args, accessToken) => accessToken,
      },
    ],
  };
  const withOwner = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [google],
      owner: "alice@example.com",
    }
  );
  await withOwner.setClient(alice, "google", {
    clientId: "own-client",
    clientSecret: "shh",
  });
  expect(withOwner.list(workspaceId, alice)[0]).toMatchObject({
    connect: "sign-in",
  });
  const { url } = (await withOwner.connect(workspaceId, alice, "google")) as {
    url: string;
  };
  const page = new URL(url);
  expect(page.pathname).toBe("/authorize");
  expect(page.searchParams.get("access_type")).toBe("offline");
  expect(page.searchParams.has("resource")).toBe(false);
  const credential = await withOwner.finishConnect(
    workspaceId,
    alice,
    "google",
    `https://localhost/golem-sign-in?code=code-3&state=${page.searchParams.get("state")}`
  );
  expect(credential.label).toBe("anna@work.example");

  const [token, accounts] = await withOwner.tools(workspaceId);
  expect(accounts!.name).toBe("google_accounts");
  const refreshes = () =>
    tokenRequests.filter(
      (request) => request.get("grant_type") === "refresh_token"
    ).length;
  const before = refreshes();
  const turn = { userId: alice.id };
  expect(await token!.execute({}, turn)).toBe("access-refreshed");
  // The token stays until shortly before it expires.
  expect(await token!.execute({}, turn)).toBe("access-refreshed");
  expect(refreshes()).toBe(before + 1);
  expect(tokenRequests.at(-1)?.get("refresh_token")).toBe("refresh-1");
  withOwner.deleteCredential(workspaceId, alice, credential.id);
  await withOwner.close();
});

test("a keeper keeps the store of each credential while Golem runs, and Golem keeps a client that its API took", async () => {
  const kept: string[] = [];
  const stopped: string[] = [];
  const secrets: string[] = [];
  const registered: string[] = [];
  const car: Connector = {
    id: "car",
    name: "Car",
    description: "A car.",
    secretLabel: null,
    oauth: new URL(signInServer.url).origin,
    registered: true,
    scope: "openid email",
    publicKey: () => "PUBLIC KEY",
    registerClient: async ({ clientId }) => {
      if (clientId === "wrong") {
        throw new Error("Car refused the client");
      }
      registered.push(clientId);
    },
    keeper: {
      keep: (store, secret) => {
        kept.push(store);
        secret().then((value) => secrets.push(value));
      },
      stop: (store) => stopped.push(store),
      close: () => undefined,
    },
    tools: [
      {
        name: "car_secret",
        description: "What the call got.",
        parameters: Type.Object({}),
        execute: async (_args, secret) => JSON.parse(secret),
      },
    ],
  };
  const options = {
    directory: join(golem.app.config.dataDirectory, "integrations"),
    catalog: [car],
    owner: "alice@example.com",
  };
  const { database, workspaces } = golem.app;
  const secretsOfServer = Secrets.forTests();
  const withOwner = new Integrations(
    database,
    secretsOfServer,
    workspaces,
    options
  );
  expect(withOwner.publicKey("car")).toBe("PUBLIC KEY");
  expect(withOwner.publicKey("shop")).toBeNull();
  await expect(
    withOwner.setClient(alice, "car", { clientId: "wrong", clientSecret: "x" })
  ).rejects.toThrow("Car refused the client");
  expect(withOwner.list(workspaceId, alice)[0]!.client?.clientId).toBeNull();
  await withOwner.setClient(alice, "car", {
    clientId: "own-client",
    clientSecret: "shh",
  });
  expect(registered).toEqual(["own-client"]);

  const { url } = (await withOwner.connect(workspaceId, alice, "car")) as {
    url: string;
  };
  const credential = await withOwner.finishConnect(
    workspaceId,
    alice,
    "car",
    `https://localhost/golem-sign-in?code=code-5&state=${new URL(url).searchParams.get("state")}`
  );
  const credentialStore = join(options.directory, credential.id);
  expect(kept).toEqual([credentialStore]);
  const [carSecret] = await withOwner.tools(workspaceId);
  expect(await carSecret!.execute({}, { userId: alice.id })).toEqual({
    store: credentialStore,
    secret: "access-refreshed",
  });
  // After a restart, Golem keeps the store again.
  const restarted = new Integrations(
    database,
    secretsOfServer,
    workspaces,
    options
  );
  expect(kept).toEqual([credentialStore, credentialStore]);
  withOwner.deleteCredential(workspaceId, alice, credential.id);
  expect(stopped).toEqual([credentialStore]);
  expect(secrets).toContain("access-refreshed");
  await restarted.close();
  await withOwner.close();
});

test("a turn picks one of its person's accounts by name, and lists them", async () => {
  const notes = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "mail",
          name: "Mail",
          description: "Mail.",
          secretLabel: "Password",
          tools: [
            {
              name: "mail_secret",
              description: "The secret a call uses",
              parameters: Type.Object({}),
              execute: async (_args, password) => password,
            },
          ],
        },
      ],
    }
  );
  const family = await notes.addCredential(workspaceId, alice, "mail", {
    label: "family@example.com",
    secret: "family",
  });
  notes.setShared(workspaceId, alice, family.id, true);
  await notes.addCredential(workspaceId, alice, "mail", {
    label: "work@example.com",
    secret: "work",
  });
  await notes.addCredential(workspaceId, alice, "mail", {
    label: "me@example.com",
    secret: "me",
  });
  const [secret, accounts] = await notes.tools(workspaceId);
  expect(secret!.parameters).toMatchObject({
    properties: { account: { type: "string" } },
  });
  const turn = { userId: alice.id };
  expect(await secret!.execute({}, turn)).toBe("me");
  expect(await secret!.execute({ account: "work@example.com" }, turn)).toBe(
    "work"
  );
  expect(await secret!.execute({ account: "family@example.com" }, turn)).toBe(
    "family"
  );
  expect(await accounts!.execute({}, turn)).toEqual([
    { account: "me@example.com", of: "own" },
    { account: "work@example.com", of: "own" },
    { account: "family@example.com", of: "own" },
  ]);
  expect(await accounts!.execute({}, { userId: null })).toEqual([
    { account: "family@example.com", of: "shared" },
  ]);
});

test("people link their WhatsApp number with a code, and agents read it through wacli", async () => {
  const directory = join(golem.app.config.dataDirectory, "whatsapp-test");
  const wacli = join(golem.app.config.dataDirectory, "wacli");
  // wacli as Golem runs it: linking gives a code, then links; a read answers with its arguments.
  await Bun.write(
    wacli,
    `#!/bin/sh
store="$2"
shift 2
case "$*" in
  "--events auth --phone"*)
    echo "Starting" >&2
    echo '{"event":"pair_code","data":{"code":"ABCD-1234"}}' >&2
    echo '{"event":"connected"}' >&2
    exec sleep 60 ;;
  "--events sync --follow")
    echo sync >> "$store/syncs"
    exec sleep 60 ;;
  "auth logout") touch "$store/logged-out" ;;
  "--json media download"*)
    command="$*"
    while [ "$1" != "--output" ]; do shift; done
    echo "$command" > "$2photo.jpg"
    printf '{"success":true,"data":{"path":"%sphoto.jpg"},"error":null}' "$2" ;;
  *) printf '{"success":true,"data":{"store":"%s","command":"%s"},"error":null}' "$store" "$*" ;;
esac
`
  );
  await chmod(wacli, 0o755);
  const whatsApp = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    { directory, catalog: [whatsAppConnector(wacli)] }
  );
  expect(whatsApp.list(workspaceId, alice)[0]).toMatchObject({
    connect: "phone",
  });
  await expect(
    whatsApp.finishConnect(workspaceId, alice, "whatsapp")
  ).rejects.toThrow("Start linking again");
  expect(
    await whatsApp.connect(workspaceId, alice, "whatsapp", {
      phone: "+420 123 456 789",
    })
  ).toEqual({
    code: "ABCD-1234",
  });
  const credential = await whatsApp.finishConnect(
    workspaceId,
    alice,
    "whatsapp"
  );
  expect(credential.label).toBe("+420 123 456 789");

  const tools = await whatsApp.tools(workspaceId);
  expect(tools.map((tool) => tool.name)).toEqual([
    "whatsapp_chats",
    "whatsapp_messages",
    "whatsapp_search",
    "whatsapp_backfill",
    "whatsapp_contacts",
    "whatsapp_draft",
    "whatsapp_send",
    "whatsapp_send_file",
    "whatsapp_save_media",
    "whatsapp_accounts",
  ]);
  const turn = { userId: alice.id };
  const store = join(directory, credential.id);
  expect(
    await tools[0]!.execute({ query: "family", unread: true }, turn)
  ).toEqual({
    store,
    command: "--json --read-only chats list --query family --unread",
  });
  // Two backfills at once wait for each other, and the sync starts again after them.
  const [first, second] = await Promise.all([
    tools[3]!.execute({ chat: "family@g.us", messages: 1000 }, turn),
    tools[3]!.execute({ chat: "partner@s.whatsapp.net" }, turn),
  ]);
  expect(first).toEqual({
    store,
    command:
      "--json --timeout 5m history backfill --chat family@g.us --count 500 --requests 2",
  });
  expect(second).toMatchObject({
    command: expect.stringContaining(
      "--chat partner@s.whatsapp.net --count 500 --requests 1"
    ),
  });
  const syncs = join(store, "syncs");
  for (let tries = 0; tries < 50 && (await readSyncs()) === 0; tries += 1) {
    await Bun.sleep(20);
  }
  expect(await readSyncs()).toBeGreaterThan(0);
  expect(
    await tools[5]!.execute(
      { phone: "+420 123 456 789", text: "On my way & late" },
      turn
    )
  ).toEqual({
    link: "https://wa.me/420123456789?text=On%20my%20way%20%26%20late",
  });
  const allowed: string[] = [];
  expect(
    await tools[6]!.execute(
      { to: "family@g.us", text: "-Home soon" },
      {
        ...turn,
        approve: async (text, approverId) => {
          allowed.push(`${approverId}: ${text}`);
        },
      }
    )
  ).toEqual({
    store,
    command: "--json send text --to=family@g.us --message=-Home soon",
  });
  expect(
    await tools[7]!.execute(
      { to: "family@g.us", file: "f1", caption: "Tonight" },
      {
        ...turn,
        file: async () => ({ path: "/files/f1-menu.pdf", name: "menu.pdf" }),
        approve: async (text, approverId) => {
          allowed.push(`${approverId}: ${text}`);
        },
      }
    )
  ).toEqual({
    store,
    command:
      "--json send file --to=family@g.us --file=/files/f1-menu.pdf --filename=menu.pdf --caption=Tonight",
  });
  expect(allowed).toEqual([
    `${alice.id}: Send on WhatsApp to family@g.us: -Home soon`,
    `${alice.id}: Send on WhatsApp to family@g.us: menu.pdf\n\nTonight`,
  ]);
  const saved = join(directory, "saved");
  expect(
    await tools[8]!.execute(
      { chat: "family@g.us", message: "M1" },
      {
        ...turn,
        save: async (write) => ({ id: "f2", name: await write(saved) }),
      }
    )
  ).toEqual({ id: "f2", name: "photo.jpg" });
  expect(await Bun.file(saved).text()).toStartWith(
    "--json media download --chat family@g.us --id M1 --output "
  );
  await expect(
    tools[8]!.execute({ chat: "family@g.us", message: "M1" }, turn)
  ).rejects.toThrow("Only an agent in a chat can save files.");

  whatsApp.deleteCredential(workspaceId, alice, credential.id);
  const unlinked = join(directory, "deleted", credential.id, "logged-out");
  for (let tries = 0; tries < 50 && !(await exists(unlinked)); tries += 1) {
    await Bun.sleep(20);
  }
  expect(await exists(unlinked)).toBe(true);
  expect(await whatsApp.tools(workspaceId)).toHaveLength(10);
  await expect(tools[0]!.execute({}, turn)).rejects.toThrow(
    "WhatsApp is not connected"
  );
  await whatsApp.close();

  async function readSyncs() {
    return (await exists(syncs))
      ? (await Bun.file(syncs).text()).trim().split("\n").length
      : 0;
  }
});

test("only a credential's owner lets Golem read it for them, and only a watched one is read", async () => {
  await golem.signIn("Bob", "bob@example.com");
  const { internalAdapter } = await golem.app.auth.$context;
  const found = (await internalAdapter.findUserByEmail("bob@example.com"))!;
  const bob = {
    id: found.user.id,
    name: found.user.name,
    email: found.user.email,
  };
  if (
    !golem.app.workspaces
      .members(workspaceId, alice)
      .some((member) => member.userId === bob.id)
  ) {
    await golem.app.workspaces.addMember(workspaceId, alice, bob.email);
  }
  const sinces: number[] = [];
  const watching = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "integrations"),
      catalog: [
        {
          id: "mail",
          name: "Mail",
          description: "Mail.",
          secretLabel: "Token",
          tools: [],
          watch: async ({ since, account, secret, seen }) => {
            sinces.push(since);
            return [
              {
                id: "m1",
                kind: "message",
                chat: "t1",
                chatName: `${account} ${await secret()}`,
                group: false,
                sender: "Carol",
                fromOwner: false,
                at: since,
                text: seen("m1") ? "seen" : "new",
                url: null,
              },
            ];
          },
          attachment: async ({ secret }, item, attachment) =>
            new TextEncoder().encode(`${item} ${attachment} ${await secret()}`),
        },
        {
          id: "lights",
          name: "Lights",
          description: "Lights.",
          secretLabel: "Token",
          tools: [],
        },
      ],
    }
  );
  const mail = await watching.addCredential(workspaceId, bob, "mail", {
    label: "bob@mail",
    secret: "token",
  });
  const lights = await watching.addCredential(workspaceId, bob, "lights", {
    label: "Home",
    secret: "token",
  });
  expect(watching.list(workspaceId, bob).map((each) => each.watchable)).toEqual(
    [true, false]
  );
  expect(watching.watched()).toEqual([]);
  await expect(watching.watch(mail.id, 1, () => false)).rejects.toThrow(
    "Golem does not watch this credential"
  );
  watching.setShared(workspaceId, bob, mail.id, true);
  expect(() => watching.setWatched(workspaceId, alice, mail.id, true)).toThrow(
    "Not found"
  );
  expect(() => watching.setWatched(workspaceId, bob, lights.id, true)).toThrow(
    "Golem cannot read this integration for you"
  );
  expect(watching.setWatched(workspaceId, bob, mail.id, true)).toMatchObject({
    shared: true,
    watched: true,
  });
  expect(watching.watched()).toEqual([
    {
      id: mail.id,
      workspaceId,
      integration: "mail",
      integrationName: "Mail",
      ownerId: bob.id,
      label: "bob@mail",
    },
  ]);
  expect(await watching.watch(mail.id, 5, () => true)).toMatchObject([
    { chatName: "bob@mail token", text: "seen", at: 5 },
  ]);
  expect(sinces).toEqual([5]);
  expect(
    new TextDecoder().decode(await watching.attachment(mail.id, "m1", "a1"))
  ).toBe("m1 a1 token");
  watching.setWatched(workspaceId, bob, mail.id, false);
  await expect(watching.attachment(mail.id, "m1", "a1")).rejects.toThrow(
    "Golem does not watch this credential"
  );
  expect(watching.watched()).toEqual([]);
});

test("only an opted-in account owner's chat receives verified read observations", async () => {
  const evidence = {
    id: "answer",
    kind: "message" as const,
    chat: "claim",
    chatName: "Claim",
    group: false,
    sender: "Builder",
    fromOwner: false,
    at: 1,
    text: "The claim is resolved.",
    url: null,
  };
  const connector: Connector = {
    id: "evidence",
    name: "Evidence",
    description: "Read evidence",
    secretLabel: "Token",
    watch: async () => [],
    observations: async (tool, _args, result) =>
      tool === "evidence_read" ? [result as typeof evidence] : [],
    tools: ["read", "draft", "fail"].map((name) => ({
      name: `evidence_${name}`,
      description: name,
      parameters: Type.Object({}),
      execute: async () => {
        if (name === "fail") {
          throw new Error("Read failed");
        }
        return evidence;
      },
    })),
  };
  const observed = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory: join(golem.app.config.dataDirectory, "observations"),
      catalog: [connector],
    }
  );
  const credential = await observed.addCredential(
    workspaceId,
    alice,
    "evidence",
    { label: "Private", secret: "token" }
  );
  const tools = await observed.tools(workspaceId);
  const read = tools.find((tool) => tool.name === "evidence_read")!;
  const received: SourceRead[] = [];
  const observe = async (observation: SourceRead) => {
    await Promise.resolve();
    received.push(observation);
  };
  await read.execute({}, { userId: alice.id, observe });
  expect(received).toEqual([]);
  observed.setWatched(workspaceId, alice, credential.id, true);
  await read.execute({}, { userId: alice.id, observe });
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    credential: { id: credential.id, ownerId: alice.id },
    tool: "evidence_read",
    result: evidence,
    items: [evidence],
  });
  await tools
    .find((tool) => tool.name === "evidence_draft")!
    .execute({}, { userId: alice.id, observe });
  await expect(
    tools
      .find((tool) => tool.name === "evidence_fail")!
      .execute({}, { userId: alice.id, observe })
  ).rejects.toThrow("Read failed");
  observed.setShared(workspaceId, alice, credential.id, true);
  await read.execute({}, { userId: notOwner.id, observe });
  await read.execute({}, { userId: alice.id });
  observed.setWatched(workspaceId, alice, credential.id, false);
  await read.execute({}, { userId: alice.id, observe });
  expect(received).toHaveLength(1);
  await observed.close();
});

test("a WhatsApp mention by internal id shows the person's name, @me for the owner, and stays a number when unknown", async () => {
  const wacli = join(golem.app.config.dataDirectory, "wacli-mentions");
  await Bun.write(
    wacli,
    `#!/bin/sh
echo '{"success":true,"data":[{"input":"111222333444555@lid","phone":"420777000111","name":"Jane Doe","resolved":true},{"input":"999888777666555@lid","phone":"420111222333","name":"Me","resolved":true},{"input":"123456789012345@lid","resolved":false}],"error":null}'
`
  );
  await chmod(wacli, 0o755);
  const message = (MsgID: string, Text: string) => ({
    ChatJID: "120363@g.us",
    ChatName: "Group",
    SenderName: "Pavel",
    Timestamp: "2026-10-01T08:00:00Z",
    FromMe: false,
    ReactionEmoji: "",
    Revoked: false,
    MediaCaption: "",
    MsgID,
    Text,
  });
  const result = {
    messages: [
      message("a", "@111222333444555 please look"),
      message("b", "@999888777666555 please look"),
      message("c", "@123456789012345 please look"),
    ],
  };
  const source = { account: "+420111222333", secret: async () => "store" };
  const read = (binary: string) =>
    whatsAppConnector(binary).observations!(
      "whatsapp_messages",
      {},
      result,
      source
    );
  expect((await read(wacli)).map((item) => item.text)).toEqual([
    "@Jane Doe please look",
    "@me please look",
    "@123456789012345 please look",
  ]);
  // A failed lookup keeps the messages.
  expect((await read("/nonexistent/wacli"))[0]!.text).toBe(
    "@111222333444555 please look"
  );
});

test("WhatsApp source reads use original incoming and outgoing text and exclude drafts and reactions", async () => {
  const connector = whatsAppConnector("unused");
  const source = { account: "+420111222333", secret: async () => "unused" };
  const base = {
    ChatJID: "420999888777@s.whatsapp.net",
    ChatName: "Builder",
    SenderName: "Builder",
    Timestamp: "2026-10-01T08:00:00Z",
    ReactionEmoji: "",
    Revoked: false,
    MediaCaption: "",
  };
  const result = {
    messages: [
      {
        ...base,
        MsgID: "incoming",
        FromMe: false,
        Text: "@420111222333 Confirmed.",
      },
      { ...base, MsgID: "outgoing", FromMe: true, Text: "I handled this." },
      {
        ...base,
        MsgID: "reaction",
        FromMe: false,
        Text: "",
        ReactionEmoji: "👍",
      },
    ],
  };
  const items = await connector.observations!(
    "whatsapp_search",
    {},
    result,
    source
  );
  expect(items.map((item) => [item.fromOwner, item.text])).toEqual([
    [false, "@me Confirmed."],
    [true, "I handled this."],
  ]);
  expect(items[0]!.at).toBe(Date.parse(base.Timestamp));
  expect(
    await connector.observations!("whatsapp_draft", {}, result, source)
  ).toEqual([]);
});
