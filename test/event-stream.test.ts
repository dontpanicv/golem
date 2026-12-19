import { expect, test } from "bun:test";
import { eventStream } from "../src/app/api.ts";

const EVENT = /data: (.*)\n\n/;

async function slowClient(keep: "latest" | "every") {
  let send!: (event: string, data: unknown) => void;
  const response = eventStream(
    async (give) => {
      send = give;
      return async () => undefined;
    },
    () => undefined,
    keep
  );
  for (let state = 0; state < 1000; state += 1) {
    send("state", state);
  }
  const reader = response.body!.getReader();
  const read = async () => {
    const { value } = await reader.read();
    return Number(new TextDecoder().decode(value).match(EVENT)![1]);
  };
  return { read, send, stop: () => reader.cancel() };
}

test("a slow client of a state stream gets the newest state, not every one before it", async () => {
  const client = await slowClient("latest");
  expect(await client.read()).toBe(0);
  expect(await client.read()).toBe(999);
  client.send("state", 1000);
  expect(await client.read()).toBe(1000);
  await client.stop();
});

test("a slow client of a stream of calls gets every one", async () => {
  const client = await slowClient("every");
  expect(await client.read()).toBe(0);
  expect(await client.read()).toBe(1);
  expect(await client.read()).toBe(2);
  await client.stop();
});
