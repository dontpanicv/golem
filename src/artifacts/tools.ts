import type { ConversationId } from "@earendil-works/pi-durable";
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { Artifact, Artifacts, ArtifactWorkspaces } from "./artifacts.ts";

const RUNTIME = `An artifact is one self-contained HTML page: a schedule, an invite, an explainer, a poll, a sign-up list, a game for the kids, or any small app. People open its link on their phones, often from WhatsApp, so make it mobile-first and good-looking. Put the CSS and JavaScript inline; scripts, styles, and fonts may also come from cdn.jsdelivr.net, unpkg.com, cdnjs.cloudflare.com, and Google Fonts. Pictures must be in the page: SVG, CSS, emoji, or data: URLs. The page cannot use fetch or reach other sites: it keeps data only through the \`golem\` object, which is ready when \`await golem.ready\` returns. Every call returns a promise.
- \`golem.me\`: { id, name, member } of the person looking. Members have their name; a public visitor's name is null until \`await golem.setName(name)\`, so ask for a name before you save anything that needs one.
- \`golem.mine.get(key)\`, \`.set(key, value)\`, \`.delete(key)\`, \`.list(prefix?)\`: data of the person looking, such as their vote, their score, or their progress. Only they can change it. \`list\` gives [{ key, value, updatedAt }].
- \`golem.everyone.list(prefix?)\`: the data of every visitor, read-only, as [{ visitor, name, key, value, updatedAt }]. Use it for results, a leaderboard, or who brings what.
- \`golem.shared.get/set/delete/list\`: one copy for everyone, such as game levels or a closed flag. Everyone reads it; only members and you change it.
Values are JSON, up to 64 KB each. A write replaces the value. Keep each person's answers in \`mine\`, so that people never overwrite each other. There are no live updates: to show what others do, call \`everyone.list\` again every few seconds. A call fails with an Error whose message says why; show it.`;

const idParameter = Type.String({ description: "The artifact id" });

/** The tools that let agents make artifacts in their topic, change them, and read the data their visitors keep. */
export function artifactTools(
  artifacts: Artifacts,
  workspaces: ArtifactWorkspaces,
  workspaceId: string,
  realmOf: (conversationId: ConversationId) => Promise<string | null>
) {
  const chatOf = (conversationId: number) => {
    const chat = workspaces.chatOf(workspaceId, conversationId);
    if (!chat) {
      throw new Error("This tool works only in a chat.");
    }
    return chat;
  };
  /** The topic an artifact belongs to: the named one, or the chat's; null, the workspace, for an orchestrator. */
  const placeOf = (
    chat: { readonly topicId: string; readonly ownerId: string | null },
    realm: string | null,
    topic: string | undefined
  ) => {
    if (topic !== undefined) {
      const name = topic.replace(/^#/, "");
      const named = workspaces
        .topicsIn(workspaceId, realm)
        .find((candidate) => candidate.name === name);
      if (!named) {
        throw new Error(
          `There is no topic #${name}. list_topics shows the topics.`
        );
      }
      return named.id;
    }
    return chat.ownerId === null ? chat.topicId : null;
  };
  /** An artifact that the realm of the tool's chat sees. */
  const artifactOf = async (id: string, conversationId: ConversationId) => {
    const artifact = artifacts
      .inWorkspace(workspaceId, await realmOf(conversationId))
      .find((candidate) => candidate.id === id);
    if (!artifact) {
      throw new Error(
        `There is no artifact ${id}. artifacts_list shows the artifacts.`
      );
    }
    return artifact;
  };
  const visibility = Type.Optional(
    Type.Union([Type.Literal("members"), Type.Literal("public")], {
      description:
        "members: only members of this workspace, signed in. public: anyone with the link, such as family on WhatsApp. Default members; choose public only when they want to share it outside the workspace.",
    })
  );

  return [
    defineTool({
      name: "artifacts_create",
      description: `Make an artifact and give its link to the people. It belongs to the topic of this chat, or to another topic you name, and stays there after the chat is settled; the orchestrator's belong to the workspace. Before you make one, look for an artifact to change with artifacts_list or recall. Never use an artifact to keep facts or a list; save files and say them in your answer. ${RUNTIME}`,
      parameters: Type.Object({
        title: Type.String({
          description: "A short title; link previews show it",
        }),
        html: Type.String({ description: "The whole HTML document" }),
        visibility,
        topic: Type.Optional(
          Type.String({
            description:
              "The name of the topic it belongs to, such as recipes, when it is not this chat's topic",
          })
        ),
      }),
      // The request key comes from the task, so a rerun after a crash finds the artifact it made before.
      replay: "safe",
      execute: async ({ topic, ...args }, api) => {
        const chat = chatOf(api.conversationId);
        const realm = await realmOf(api.conversationId);
        const artifact = artifacts.create(chat, placeOf(chat, realm, topic), {
          ...args,
          requestKey: `${workspaceId}:${api.taskId}`,
          createdBy: realm ?? "golem",
        });
        return text(
          `Made the artifact.\n${describe(artifact)}\nShow it in your answer with ![${artifact.title}](artifact:${artifact.id}).`
        );
      },
    }),

    defineTool({
      name: "artifacts_update",
      description:
        "Replace the HTML, title, or visibility of an artifact. Its data stays, so read it with artifacts_data before you change how the page stores it.",
      parameters: Type.Object({
        id: idParameter,
        title: Type.Optional(Type.String()),
        html: Type.Optional(
          Type.String({ description: "The whole new HTML document" })
        ),
        visibility,
      }),
      replay: "safe",
      execute: async ({ id, ...changes }, api) =>
        text(
          `Changed the artifact.\n${describe(artifacts.update(workspaceId, (await artifactOf(id, api.conversationId)).id, changes))}`
        ),
    }),

    defineTool({
      name: "artifacts_edit",
      description:
        "Change part of an artifact's HTML: replace the one place where `find` occurs with `replace`. Cheaper than artifacts_update for small changes. artifacts_read shows the HTML.",
      parameters: Type.Object({
        id: idParameter,
        find: Type.String({ description: "Text that occurs exactly once" }),
        replace: Type.String(),
      }),
      execute: async ({ id, find, replace }, api) => {
        const html = artifacts.html(
          (await artifactOf(id, api.conversationId)).id
        );
        const count = html.split(find).length - 1;
        if (count !== 1) {
          throw new Error(
            `The text occurs ${count} times; give text that occurs exactly once.`
          );
        }
        artifacts.update(workspaceId, id, {
          html: html.replace(find, () => replace),
        });
        return text("Changed the artifact.");
      },
    }),

    defineTool({
      name: "artifacts_read",
      description: "The HTML of an artifact.",
      parameters: Type.Object({ id: idParameter }),
      replay: "safe",
      // All of the largest page, at up to 3 bytes for each UTF-16 unit.
      outputLimits: { maxBytes: 3 * artifacts.maxHtml },
      execute: async ({ id }, api) =>
        text(artifacts.html((await artifactOf(id, api.conversationId)).id)),
    }),

    defineTool({
      name: "artifacts_list",
      description:
        "List the artifacts of this workspace, newest first, with their links, topics, and the chats that made them.",
      parameters: Type.Object({}),
      replay: "safe",
      execute: async (_args, api) => {
        const realm = await realmOf(api.conversationId);
        const topics = workspaces.topicsIn(workspaceId, realm);
        const chats = workspaces.chatsIn(workspaceId, realm);
        const list = artifacts
          .inWorkspace(workspaceId, realm)
          .map((artifact) => {
            const topic = topics.find(
              (candidate) => candidate.id === artifact.topicId
            );
            const chat = chats.find(
              (candidate) => candidate.id === artifact.chatId
            );
            const place = topic ? `Topic: #${topic.name}` : "The workspace's";
            return `${describe(artifact)}\n${place}\nMade in: [${chat?.title}](chat:${artifact.chatId})`;
          });
        return text(list.join("\n\n") || "This workspace has no artifacts.");
      },
    }),

    defineTool({
      name: "artifacts_data",
      description:
        "Read the data an artifact keeps: the shared records (visitor null) and each visitor's records, with their names.",
      parameters: Type.Object({
        id: idParameter,
        prefix: Type.Optional(
          Type.String({ description: "Only keys that start with it" })
        ),
      }),
      replay: "safe",
      execute: async ({ id, prefix }, api) => {
        const records = artifacts.records(
          (await artifactOf(id, api.conversationId)).id,
          prefix
        );
        return text(
          records.length
            ? records.map((record) => JSON.stringify(record)).join("\n")
            : "The artifact keeps no data yet."
        );
      },
    }),

    defineTool({
      name: "artifacts_set_data",
      description:
        "Write or delete a shared record of an artifact, such as its settings, the levels of a game, or a flag that closes a poll. An artifact keeps at most 10 MB of records, up to 64 KB in each value; a record you delete stops counting.",
      parameters: Type.Object({
        id: idParameter,
        key: Type.String(),
        value: Type.Unknown({
          description: "Any JSON value; null deletes the record",
        }),
      }),
      replay: "safe",
      execute: async ({ id, key, value }, api) => {
        const artifact = await artifactOf(id, api.conversationId);
        if (value === null || value === undefined) {
          artifacts.moveSharedAside(artifact.id, key);
          return text("Deleted the record.");
        }
        artifacts.write(artifact.id, "shared", key, value);
        return text("Saved the record.");
      },
    }),
  ];
}

function describe(artifact: Artifact): string {
  return `${artifact.title} (id ${artifact.id}, ${artifact.visibility === "public" ? "anyone with the link" : "members only"}, ${artifact.visitors} visitors)\nLink: ${artifact.url}`;
}

function text(value: string) {
  return { output: [{ type: "text" as const, text: value }] };
}
