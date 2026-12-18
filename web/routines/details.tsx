import { queryCollectionOptions } from "@tanstack/query-db-collection";
import { createCollection, eq, useLiveQuery } from "@tanstack/react-db";
import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { request } from "../app/api.ts";
import { keyed } from "../app/collections.ts";
import { queryClient } from "../app/query.ts";
import type { Routine, RoutineOutcome, RoutineRun } from "../app/types.ts";
import { briefQuery } from "../chats/data.ts";
import { AgentText } from "../chats/message.tsx";
import {
  Badge,
  Button,
  Empty,
  Menu,
  PageSection,
  SettingsCard,
  SettingsRow,
  Switch,
} from "../ui/components.tsx";
import { placeWords, weekdayTime } from "../ui/format.ts";
import { Icon } from "../ui/icon.tsx";
import { showError, showToast } from "../ui/toast.tsx";
import { topicsOf } from "../workspaces/data.ts";

const OUTCOMES: Record<
  RoutineOutcome,
  { label: string; tone?: "accent" | "success" | "danger" }
> = {
  running: { label: "Running", tone: "accent" },
  quiet: { label: "Quiet" },
  posted: { label: "Posted", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
};

interface RoutineList {
  readonly routines: Routine[];
  readonly runs: RoutineRun[];
}

function routinesKey(key: string) {
  const [workspaceId] = key.split("/");
  return ["workspaces", workspaceId, "routines", key];
}

function routinesRequest(key: string, signal?: AbortSignal) {
  const [workspaceId, topicId] = key.split("/");
  return request<RoutineList>(
    `/workspaces/${workspaceId}/topics/${topicId}/routines`,
    { signal }
  );
}

/** The routines of a topic, `<workspace id>/<topic id>`. Pausing or deleting one shows at once. */
const routinesOf = keyed((key: string) =>
  createCollection(
    queryCollectionOptions({
      id: `routines:${key}`,
      queryKey: routinesKey(key),
      queryClient,
      queryFn: ({ signal }) => routinesRequest(key, signal),
      select: (list) => list.routines,
      getKey: (routine) => routine.id,
      onUpdate: async ({ transaction, collection }) => {
        for (const mutation of transaction.mutations) {
          await request(`/routines/${mutation.key}`, {
            method: "PUT",
            body: { enabled: mutation.modified.enabled },
          });
        }
        await collection.utils.refetch();
      },
      onDelete: async ({ transaction, collection }) => {
        for (const mutation of transaction.mutations) {
          await request(`/routines/${mutation.key}`, { method: "DELETE" });
        }
        await collection.utils.refetch();
      },
    })
  )
);

const route = getRouteApi("/signed-in/w/$workspaceId/topic/$topicId");

/**
 * A topic's name, its summary, its routines, their newest runs, and its brief, which can be long, under its chats. People
 * create routines by asking an agent; the model writes the summary and the brief from the topic's chats.
 */
export function TopicDetails() {
  const { workspaceId, topicId } = route.useParams();
  const key = `${workspaceId}/${topicId}`;
  const navigate = useNavigate();
  const { data: topic } = useLiveQuery({
    query: (q) =>
      q
        .from({ topic: topicsOf(workspaceId) })
        .where(({ topic: row }) => eq(row.id, topicId))
        .findOne(),
  });
  const brief = useQuery(briefQuery(workspaceId, topicId)).data?.brief;
  const routines = routinesOf(key);
  const { data: rows = [] } = useLiveQuery({
    query: (q) => q.from({ routine: routines }),
  });
  // The runs come with the routines, in the same response.
  const runs =
    useQuery({
      queryKey: routinesKey(key),
      queryFn: ({ signal }) => routinesRequest(key, signal),
      select: (list) => list.runs,
    }).data ?? [];
  const runNow = async (routine: Routine) => {
    try {
      await request(`/routines/${routine.id}/runs`, { method: "POST" });
      showToast("success", `${routine.name} runs now`);
      await queryClient.invalidateQueries({ queryKey: routinesKey(key) });
    } catch (error) {
      showError(error);
    }
  };
  return (
    <>
      {topic ? (
        <PageSection title="Topic">
          <SettingsCard>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const name = String(
                  new FormData(event.currentTarget).get("name")
                ).trim();
                if (name === topic.name) {
                  return;
                }
                topicsOf(workspaceId)
                  .update(topicId, (draft) => {
                    draft.name = name;
                  })
                  .when("settled")
                  .then(() => showToast("success", "Saved"))
                  .catch(showError);
              }}
            >
              <SettingsRow label="Name">
                <input
                  aria-label="Name"
                  className="input"
                  defaultValue={topic.name}
                  key={topic.name}
                  name="name"
                  required
                />
                <Button label="Save" type="submit" />
              </SettingsRow>
            </form>
          </SettingsCard>
        </PageSection>
      ) : null}
      {topic?.summary ? (
        <PageSection title="Summary">
          <p className="page-text">{topic.summary}</p>
        </PageSection>
      ) : null}
      <PageSection title="Routines">
        {rows.length > 0 ? (
          <SettingsCard>
            {rows.map((routine) => (
              <SettingsRow
                description={routineWhen(routine)}
                key={routine.id}
                label={routine.name}
                lead={<Icon name={routine.place ? "place" : "play"} />}
              >
                <Switch
                  checked={routine.enabled}
                  label={`Run ${routine.name}`}
                  onChange={(enabled) =>
                    routines
                      .update(routine.id, (draft) => {
                        draft.enabled = enabled;
                      })
                      .when("settled")
                      .catch(showError)
                  }
                />
                <Menu
                  entries={[
                    ...(routine.chatId
                      ? [
                          {
                            kind: "action" as const,
                            label: "Open chat",
                            icon: "compose" as const,
                            onSelect: () =>
                              navigate({
                                to: "/w/$workspaceId/chat/$chatId",
                                params: {
                                  workspaceId,
                                  chatId: routine.chatId!,
                                },
                              }),
                          },
                        ]
                      : []),
                    {
                      kind: "action",
                      label: "Run now",
                      icon: "play",
                      onSelect: () => runNow(routine),
                    },
                    {
                      kind: "action",
                      label: "Delete",
                      icon: "trash",
                      onSelect: () =>
                        routines
                          .delete(routine.id)
                          .when("settled")
                          .then(() =>
                            showToast("success", `${routine.name} deleted`)
                          )
                          .catch(showError),
                    },
                  ]}
                  trigger={
                    <Button
                      icon="more"
                      label={`${routine.name} actions`}
                      size="icon"
                      variant="ghost"
                    />
                  }
                />
              </SettingsRow>
            ))}
          </SettingsCard>
        ) : (
          <Empty title="No routines yet" />
        )}
      </PageSection>
      <PageSection title="Runs">
        {runs.length > 0 ? (
          <SettingsCard>
            {runs.map((run) => (
              <SettingsRow
                compact
                description={[weekdayTime(run.startedAt), run.error]
                  .filter(Boolean)
                  .join(" · ")}
                key={run.id}
                label={run.routineName}
              >
                <Badge
                  label={OUTCOMES[run.outcome].label}
                  tone={OUTCOMES[run.outcome].tone}
                />
              </SettingsRow>
            ))}
          </SettingsCard>
        ) : (
          <Empty title="No runs yet" />
        )}
      </PageSection>
      {brief ? (
        <PageSection title="Brief">
          <div className="page-text prose">
            <AgentText
              // The brief's headings sit under the section's own heading.
              text={brief.text.replace(/^#{1,2} /gm, "### ")}
              workspaceId={workspaceId}
            />
          </div>
        </PageSection>
      ) : null}
    </>
  );
}

/** Its next run, its place, or Paused. */
function routineWhen(routine: Routine): string {
  if (!routine.enabled) {
    return "Paused";
  }
  if (routine.place) {
    return placeWords(routine.place);
  }
  return routine.nextRunAt === null
    ? "Paused"
    : `Next ${weekdayTime(routine.nextRunAt)}`;
}
