import { afterAll, beforeAll, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Artifact } from "../artifacts/artifacts.ts";
import type { Message } from "../chats/chats.ts";
import type { ChatRef, ChatSummary } from "../workspaces/workspaces.ts";
import type { Embedder, EmbedInput } from "./embedder.ts";
import { tools } from "./extract.ts";
import type {
  ArtifactReader,
  ChatReader,
  WorkspaceDirectory,
} from "./search.ts";
import { Indexer } from "./search.ts";

let dataDirectory: string;
beforeAll(async () => {
  dataDirectory = await mkdtemp(join(tmpdir(), "golem-indexer-"));
});
afterAll(() => rm(dataDirectory, { recursive: true, force: true }));

/** The directory the indexer reads: workspace ids, and the chats of each workspace and the topics they are in. */
function directory(
  ids: readonly string[] = [],
  chats: readonly (ChatSummary & ChatRef)[] = []
): WorkspaceDirectory {
  return {
    ids: () => [...ids],
    chatsIn: () => [...chats],
    allChatsIn: () => [...chats],
    topicsIn: () => topics(),
    allTopicsIn: () => topics(),
  };
  function topics() {
    return [...new Set(chats.map((chat) => chat.topicId))].map((id) => ({
      id,
      name: id,
      ownerId: null,
      summary: null,
      icon: null,
      chats: [],
    }));
  }
}

/** Artifacts with their HTML, instead of the database. */
function artifactsWith(
  pages: readonly { artifact: Artifact; html: string }[] = []
): ArtifactReader {
  return {
    inWorkspace: () => pages.map((page) => page.artifact),
    allInWorkspace: () => pages.map((page) => page.artifact),
    html: (id) => pages.find((page) => page.artifact.id === id)!.html,
  };
}

function message(
  id: string,
  text: string,
  state: Partial<Message> = {}
): Message {
  return {
    id,
    text,
    author: "Anna",
    authorId: null,
    agent: false,
    failed: false,
    files: [],
    streaming: false,
    time: 0,
    work: null,
    ...state,
  };
}

/** Chat messages come from lists by chat id instead of a session file. */
function chatsWith(
  messages: Readonly<Record<string, readonly Message[]>>
): ChatReader {
  return {
    messages: async (chat) => ({
      messages: messages[chat.id] ?? [],
      running: false,
      approvals: [],
    }),
    version: async (chat) => String(messages[chat.id]?.length ?? 0),
  };
}

/** A vector with one component set: equal axes mean equal meaning. */
function axis(index: number): Float32Array {
  const vector = new Float32Array(768);
  vector[index] = 1;
  return vector;
}

/**
 * Pictures and the word "beach" share one axis, other text another. Media can be made to fail, as when the model
 * stops while a file is read.
 */
function testEmbedder() {
  const state = { failMedia: false, failText: false, ready: true };
  const embedder: Embedder = {
    fingerprint: "test-axes",
    ready: () => state.ready,
    embed: async (inputs: readonly EmbedInput[]) => {
      const media = inputs.some((input) => typeof input !== "string");
      if ((media && state.failMedia) || (!media && state.failText)) {
        throw new Error("the model stopped");
      }
      return inputs.map((input) =>
        typeof input !== "string" || input.includes("beach") ? axis(0) : axis(1)
      );
    },
  };
  return { embedder, state };
}

/** Calls `check` until it returns true, or fails after `milliseconds`. */
async function until(
  check: () => boolean | Promise<boolean>,
  milliseconds = 5000
): Promise<void> {
  const end = Date.now() + milliseconds;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error("The condition did not become true in time");
    }
    await Bun.sleep(20);
  }
}

test("start creates each workspace's folders and indexes a new file soon after it is saved", async () => {
  const data = join(dataDirectory, "watch");
  const indexer = new Indexer(
    data,
    directory(["family"]),
    chatsWith({}),
    artifactsWith(),
    null
  );
  try {
    indexer.start();
    for (const folder of ["notes", "people", "raw", "topics"]) {
      expect(
        statSync(join(data, "workspaces", "family", folder)).isDirectory()
      ).toBe(true);
    }
    await indexer.scan("family");
    expect(indexer.status("family")).toEqual({
      sources: 0,
      segments: 0,
      waiting: 0,
      model: false,
    });

    await Bun.write(
      join(data, "workspaces", "family", "notes", "shopping.md"),
      "# Shopping\n\nBuy oat milk and apples."
    );
    await until(
      async () =>
        (await indexer.search("family", "oat milk", 20, null)).results
          .length === 1
    );
    const found = await indexer.search("family", "oat milk", 20, null);
    expect(found.semantic).toBe(false);
    expect(found.results[0]).toMatchObject({
      kind: "note",
      title: "Shopping",
      uri: "notes/shopping.md",
    });
  } finally {
    await indexer.close();
  }
});

test("a scan indexes finished chat messages, artifacts, and topic files, and skips what it cannot use", async () => {
  const data = join(dataDirectory, "chats");
  const chats = directory(
    ["family"],
    [
      {
        id: "t1",
        workspaceId: "family",
        conversationId: 1,
        topicId: "c1",
        title: "Holiday",
        updatedAt: 5,
        settledAt: null,
        ownerId: null,
        realm: null,
      },
      {
        id: "t2",
        workspaceId: "family",
        conversationId: 2,
        topicId: "c1",
        title: "Empty",
        updatedAt: 6,
        settledAt: null,
        ownerId: null,
        realm: null,
      },
    ]
  );
  const topic = join(data, "workspaces", "family", "topics", "c1");
  await mkdir(join(topic, "files"), { recursive: true });
  await Bun.write(
    join(topic, "files", "tickets.txt"),
    "Ferry tickets for Saturday"
  );
  await Bun.write(
    join(
      data,
      "workspaces",
      "family",
      "people",
      "alice",
      "files",
      "~$draft.docx"
    ),
    "lock"
  );
  await Bun.write(
    join(
      data,
      "workspaces",
      "family",
      "people",
      "alice",
      "files",
      "broken report.docx"
    ),
    "not a zip"
  );
  const indexer = new Indexer(
    data,
    chats,
    chatsWith({
      t1: [
        message("m1", "We take the ferry to the island"),
        message("m2", "ferry answer in progress", { streaming: true }),
        message("m3", "ferry answer that failed", { failed: true }),
        message("m4", "Sent.", {
          agent: true,
          work: {
            startedAt: 0,
            endedAt: 1,
            stopped: false,
            steps: [
              {
                kind: "tool",
                text: "",
                tool: "execute",
                input:
                  '{"code": "google_mail_send({to: [\'office@quaybuilders.example\']})"}',
                output: null,
                running: false,
                failed: false,
              },
            ],
          },
        }),
      ],
    }),
    artifactsWith([
      {
        artifact: {
          id: "amber-fox",
          topicId: "c1",
          chatId: "t1",
          title: "Island trip",
          visibility: "members",
          url: "http://golem.test/a/amber-fox",
          visitors: 0,
          createdAt: 1,
          updatedAt: 1,
        },
        html: "<html><head><title>x</title><style>.ferry{}</style></head><body><h1>Island trip</h1><p>Ferry at 9:00</p></body></html>",
      },
    ]),
    null
  );
  try {
    await indexer.scan("family");
    const { results } = await indexer.search("family", "ferry", 20, null);
    expect(
      results
        .map((result) => [
          result.kind,
          result.uri,
          result.chatId,
          result.topicId,
        ])
        .sort()
    ).toEqual([
      ["artifact", "artifact:amber-fox", "t1", "c1"],
      ["chat", "chat:t1", "t1", "c1"],
      ["file", "topics/c1/files/tickets.txt", null, "c1"],
    ]);
    // The artifact's heading repeats its title, so the snippet leaves it out.
    expect(results.find((result) => result.kind === "artifact")?.snippet).toBe(
      "Ferry at 9:00"
    );
    expect(results.find((result) => result.kind === "chat")?.snippet).toBe(
      "Anna: We take the ferry to the island"
    );
    expect((await indexer.search("family", "draft", 20, null)).results).toEqual(
      []
    );
    // A tool call's arguments find the chat by whom it wrote to.
    expect(
      (await indexer.search("family", "quaybuilders", 20, null)).results.map(
        (result) => result.uri
      )
    ).toEqual(["chat:t1"]);
    // A file Golem cannot read is still found by its name, with no snippet of its stored path.
    expect(
      (
        await indexer.search("family", "broken report", 20, "alice")
      ).results.map((result) => [result.uri, result.snippet])
    ).toEqual([["people/alice/files/broken report.docx", ""]]);
    // A person's own files, which their orchestrator keeps, are theirs alone.
    for (const realm of ["bob", null]) {
      expect(
        (await indexer.search("family", "broken report", 20, realm)).results
      ).toEqual([]);
    }
    expect(() => indexer.status("../other")).toThrow("Invalid workspace id");
  } finally {
    await indexer.close();
  }
});

test("search leaves out a deleted topic and a deleted artifact at once, before the next scan", async () => {
  const data = join(dataDirectory, "deleted");
  const live = { topics: ["c1"], artifacts: true };
  const chat = {
    id: "t1",
    workspaceId: "family",
    conversationId: 1,
    topicId: "c1",
    title: "Holiday",
    updatedAt: 5,
    settledAt: null,
    ownerId: null,
    realm: null,
  };
  const artifact = {
    id: "amber-fox",
    topicId: null,
    chatId: "t1",
    title: "Island trip",
    visibility: "members" as const,
    url: "http://golem.test/a/amber-fox",
    visitors: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const liveTopics = () =>
    live.topics.map((id) => ({
      id,
      name: id,
      ownerId: null,
      summary: null,
      icon: null,
      chats: [],
    }));
  const indexer = new Indexer(
    data,
    {
      ids: () => ["family"],
      chatsIn: () => [chat],
      allChatsIn: () => [chat],
      topicsIn: () => liveTopics(),
      allTopicsIn: () => liveTopics(),
    },
    chatsWith({ t1: [message("m1", "We take the ferry to the island")] }),
    {
      inWorkspace: () => (live.artifacts ? [artifact] : []),
      allInWorkspace: () => (live.artifacts ? [artifact] : []),
      html: () => "<p>Ferry at 9:00</p>",
    },
    null
  );
  const found = async () =>
    (await indexer.search("family", "ferry", 20, null)).results
      .map((result) => result.uri)
      .sort();
  try {
    await indexer.scan("family");
    expect(await found()).toEqual(["artifact:amber-fox", "chat:t1"]);
    live.topics = [];
    expect(await found()).toEqual(["artifact:amber-fox"]);
    live.artifacts = false;
    expect(await found()).toEqual([]);
  } finally {
    await indexer.close();
  }
});

test("pictures read while the model is down are read again, and text waits for the background pass", async () => {
  const data = join(dataDirectory, "media");
  const fakeFfmpeg = join(dataDirectory, "ffmpeg");
  await Bun.write(
    fakeFfmpeg,
    "#!/bin/sh\nprintf '\\377\\330beach\\377\\331'\n"
  );
  await chmod(fakeFfmpeg, 0o755);
  const files = join(data, "workspaces", "family", "people", "alice", "files");
  await mkdir(files, { recursive: true });
  await Bun.write(join(files, "IMG_0001.jpg"), "jpeg");
  await Bun.write(
    join(data, "workspaces", "family", "notes", "trip.md"),
    "The children want to visit the mountain lake again next summer"
  );
  const { embedder, state } = testEmbedder();
  const indexer = new Indexer(
    data,
    directory(),
    chatsWith({}),
    artifactsWith(),
    embedder
  );
  const real = tools.ffmpeg;
  tools.ffmpeg = fakeFfmpeg;
  try {
    state.failMedia = true;
    await indexer.scan("family");
    expect(indexer.status("family")).toMatchObject({ waiting: 0, model: true });
    expect(
      (await indexer.search("family", "beach", 20, "alice")).results.map(
        (result) => result.modality
      )
    ).toEqual([]);

    state.failMedia = false;
    await indexer.scan("family");
    const beach = await indexer.search("family", "beach", 20, "alice");
    expect(beach.semantic).toBe(true);
    expect(
      beach.results.map((result) => [result.title, result.modality])
    ).toEqual([["IMG_0001", "image"]]);

    // Without a query vector, search still answers by keywords.
    state.failText = true;
    const lake = await indexer.search("family", "mountain lake", 20, null);
    expect(lake.semantic).toBe(false);
    expect(lake.results.map((result) => result.title)).toEqual(["trip"]);
  } finally {
    tools.ffmpeg = real;
    await indexer.close();
  }
});
