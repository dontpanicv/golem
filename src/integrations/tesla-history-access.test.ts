import { expect, test } from "bun:test";
import { join } from "node:path";
import { startTestApp } from "../../test/harness.ts";
import type { User } from "../platform/auth.ts";
import { Secrets } from "../platform/secrets.ts";
import { Integrations } from "./integrations.ts";
import { teslaConnector } from "./tesla.ts";
import { recordTeslaObservation } from "./tesla-history.ts";

test("Tesla history uses the selected account's store, checks membership and respects private, shared and deleted credentials", async () => {
  const golem = await startTestApp();
  const directory = join(golem.app.config.dataDirectory, "history-access");
  const connector = teslaConnector({
    binary: "tesla-control",
    directory,
    domain: "golem.example.com",
    request: (async () => {
      throw new Error("Local history must not call Tesla.");
    }) as unknown as typeof fetch,
    run: async () => {
      throw new Error("Local history must not send commands.");
    },
  });
  const integrations = new Integrations(
    golem.app.database,
    Secrets.forTests(),
    golem.app.workspaces,
    {
      directory,
      // Exercise the real history tool and credential wrapper without an OAuth server or a background poll.
      catalog: [
        {
          ...connector,
          oauth: undefined,
          registered: false,
          secretLabel: "Token",
          keeper: {
            keep: () => undefined,
            stop: () => undefined,
            close: () => undefined,
          },
        },
      ],
    }
  );
  try {
    const people: User[] = [];
    for (const name of ["Alice", "Bob", "Eve"]) {
      const email = `${name.toLowerCase()}@example.com`;
      await golem.signIn(name, email);
      const { internalAdapter } = await golem.app.auth.$context;
      const found = (await internalAdapter.findUserByEmail(email))!;
      people.push({ id: found.user.id, name, email });
    }
    const [alice, bob, outsider] = people as [User, User, User];
    const workspaceId = (await golem.app.workspaces.create(alice, "Family")).id;
    await golem.app.workspaces.addMember(workspaceId, alice, bob.email);
    const own = await integrations.addCredential(workspaceId, alice, "tesla", {
      label: "Alice car",
      secret: "fixture",
    });
    const other = await integrations.addCredential(workspaceId, bob, "tesla", {
      label: "Bob car",
      secret: "fixture",
    });
    const now = Date.now() - 1000;
    recordTeslaObservation(
      join(directory, own.id),
      { vin: "TEST-ALICE", state: "asleep" },
      now,
      now,
      "not_requested"
    );
    recordTeslaObservation(
      join(directory, other.id),
      { vin: "TEST-BOB", state: "offline" },
      now,
      now,
      "not_requested"
    );
    const tool = (await integrations.tools(workspaceId)).find(
      (each) => each.name === "tesla_history"
    )!;
    expect(await tool.execute({}, { userId: alice.id })).toMatchObject({
      observations: [{ vin: "TEST-ALICE", state: "asleep" }],
    });
    expect(await tool.execute({}, { userId: bob.id })).toMatchObject({
      observations: [{ vin: "TEST-BOB", state: "offline" }],
    });
    await expect(
      tool.execute({ account: "Bob car" }, { userId: alice.id })
    ).rejects.toThrow();
    await expect(tool.execute({}, { userId: outsider.id })).rejects.toThrow();
    const command = (await integrations.tools(workspaceId)).find(
      (each) => each.name === "tesla_command"
    )!;
    await expect(
      command.execute({ command: "climate_on" }, { userId: alice.id })
    ).rejects.toThrow("Only an agent in a chat");
    await expect(
      command.execute({ command: "climate_on" }, { userId: null })
    ).rejects.toThrow();
    integrations.setShared(workspaceId, bob, other.id, true);
    expect(
      await tool.execute({ account: "Bob car" }, { userId: alice.id })
    ).toMatchObject({ observations: [{ vin: "TEST-BOB" }] });
    integrations.deleteCredential(workspaceId, bob, other.id);
    await expect(
      tool.execute({ account: "Bob car" }, { userId: alice.id })
    ).rejects.toThrow();
  } finally {
    await integrations.close();
    connector.keeper!.close();
    await golem.close();
  }
});
