import { expect, test } from "vitest";
import { requiredPoint } from "@/shared/schemas.ts";

test("geometry endpoints preserve forward and backward indices", () => {
  expect(
    requiredPoint(
      [
        [1, 2],
        [3, 4],
      ],
      0,
    ),
  ).toEqual([1, 2]);
  expect(
    requiredPoint(
      [
        [1, 2],
        [3, 4],
      ],
      -1,
    ),
  ).toEqual([3, 4]);
  expect(() => requiredPoint([], -1)).toThrow("Missing geometry point at index -1");
  expect(() => requiredPoint([[1, 2]], 2)).toThrow("Missing geometry point at index 2");
});
