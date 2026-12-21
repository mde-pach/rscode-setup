import { expect, test } from "vitest";
import { clamp } from "./ranges";

test("above", () => {
	expect(clamp(9, 0, 5)).toBe(5);
});

test("below", () => {
	expect(clamp(-1, 0, 5)).toBe(0);
});
