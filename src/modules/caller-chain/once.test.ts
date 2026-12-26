import { expect, test } from "bun:test";
import { once } from "./once";

test("it is made when first asked for, and never again", () => {
  let made = 0;
  const library = once(() => {
    made += 1;
    return { made };
  });
  expect(made).toBe(0);
  const first = library();
  expect(library()).toBe(first);
  expect(made).toBe(1);
});

test("one that can't be made is tried again the next time", () => {
  let asked = 0;
  const library = once(() => {
    asked += 1;
    if (asked === 1) throw new Error("not found");
    return asked;
  });
  expect(library).toThrow("not found");
  expect(library()).toBe(2);
});
