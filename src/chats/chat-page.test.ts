import { expect, test } from "bun:test";
import type { ChatMessages, Message } from "./chats.ts";
import { messagePage } from "./chats.ts";

const chat = (count: number, size: number): ChatMessages => ({
  messages: Array.from(
    { length: count },
    (_, index) =>
      ({ id: String(index), text: "x".repeat(size) }) as unknown as Message
  ),
  running: false,
  approvals: [],
});

test("a short chat is one page", () => {
  expect(messagePage(chat(3, 10))).toEqual({ ...chat(3, 10), earlier: false });
});

test("the pages of a long chat give every message once, in order", () => {
  const long = chat(1200, 2000);
  const seen: string[] = [];
  let page = messagePage(long);
  expect(JSON.stringify(page).length).toBeLessThan(120_000);
  seen.unshift(...page.messages.map(({ id }) => id));
  while (page.earlier) {
    page = messagePage(long, seen[0]);
    seen.unshift(...page.messages.map(({ id }) => id));
  }
  expect(seen).toEqual(long.messages.map(({ id }) => id));
});

test("a page holds at least 10 messages, also large ones", () => {
  const page = messagePage(chat(12, 90_000));
  expect(page.messages.map(({ id }) => id)).toHaveLength(10);
  expect(page.earlier).toBe(true);
  expect(() => messagePage(chat(1, 1), "gone")).toThrow();
});
