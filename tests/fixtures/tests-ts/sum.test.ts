import { expect, test } from "vitest";
import { sum } from "./sum";

test("ok", () => {
  expect(sum(1, 1)).toBe(2);
});

test("broken", () => {
  expect(sum(1, 1)).toBe(3);
});
