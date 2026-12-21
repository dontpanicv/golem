import { expect, test } from "bun:test";
import { ApiError, followEvents, retriable } from "./api.ts";

test("a message waits when the connection or the server fails, and is dropped when Golem refuses it", () => {
  expect(retriable(new TypeError("Failed to fetch"))).toBe(true);
  for (const status of [500, 502, 503, 401, 408, 429]) {
    expect([status, retriable(new ApiError(status, ""))]).toEqual([
      status,
      true,
    ]);
  }
  for (const status of [400, 403, 404, 413]) {
    expect([status, retriable(new ApiError(status, ""))]).toEqual([
      status,
      false,
    ]);
  }
});

test("an event stream that a proxy refused opens again, and its old state is cleared", async () => {
  const opened: FakeStream[] = [];
  class FakeStream extends EventTarget {
    static readonly CLOSED = 2;
    readyState = 1;
    constructor() {
      super();
      opened.push(this);
    }
    close() {
      this.readyState = FakeStream.CLOSED;
    }
  }
  const { EventSource, document } = globalThis as Record<string, unknown>;
  Object.assign(globalThis, {
    EventSource: FakeStream,
    document: Object.assign(new EventTarget(), { hidden: false }),
  });
  let lost = 0;
  const stop = followEvents(
    "/working",
    () => undefined,
    () => {
      lost += 1;
    }
  );
  opened[0]!.readyState = FakeStream.CLOSED;
  opened[0]!.dispatchEvent(new Event("error"));
  expect(lost).toBe(1);
  await Bun.sleep(2100);
  expect(opened.length).toBe(2);
  stop();
  expect(opened[1]!.readyState).toBe(FakeStream.CLOSED);
  Object.assign(globalThis, { EventSource, document });
});
