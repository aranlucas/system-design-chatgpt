import { describe, expect, test } from "vitest";
import {
  elementAttribute,
  requiredElementAttribute,
  type ElementAttributes,
} from "@/shared/element-attributes.ts";
import { storedElementSchema } from "@/shared/schemas.ts";

type MalformedField = [key: keyof ElementAttributes, value: unknown];

const core = {
  id: "attribute-test",
  type: "frame",
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
};

describe("typed reads of opaque Excalidraw extensions", () => {
  test("validates only the field being consumed and never narrows stored data", () => {
    const original = { ...core, name: "Frame", text: 42, futureExtension: { enabled: true } };
    const parsed = storedElementSchema.parse(original);

    expect(parsed).toBe(original);
    expect(elementAttribute(parsed, "name")).toBe("Frame");
    expect(() => elementAttribute(parsed, "text")).toThrow(/Invalid input/);
    expect(parsed).toEqual(original);
  });

  test("supports nullable frame names and readonly library arrays", () => {
    const original = { ...core, name: null, groupIds: Object.freeze(["group"]) };

    expect(elementAttribute(original, "name")).toBeNull();
    expect(elementAttribute(original, "groupIds")).toEqual(["group"]);
    expect(original.groupIds).toEqual(["group"]);
  });

  test("preserves opaque metadata identity and own keys when reading named fields", () => {
    const metadata: unknown = JSON.parse(
      '{"author":"agent","autoFit":"owned elsewhere","__proto__":{"foreign":true},"future":{"count":3}}',
    );

    const original = { ...core, customData: metadata };
    const result = requiredElementAttribute(original, "customData");

    expect(result).toBe(metadata);
    expect(result.author).toBe("agent");
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(JSON.stringify(result)).toBe(JSON.stringify(metadata));
  });

  test("validates bindings while retaining versioned binding fields", () => {
    const binding = { elementId: "target", fixedPoint: [0.5, 1], futureBinding: "preserved" };
    const original = { ...core, startBinding: binding };

    expect(requiredElementAttribute(original, "startBinding")).toBe(binding);
    expect(() =>
      elementAttribute({ ...core, startBinding: { elementId: 42 } }, "startBinding"),
    ).toThrow(/Invalid input/);
  });

  test.each<MalformedField>([
    ["text", null],
    ["fontSize", "20"],
    ["fontSize", Number.NaN],
    ["labelPosition", Infinity],
    ["elbowed", 1],
    ["frameId", 7],
    ["groupIds", null],
    ["groupIds", ["group", 7]],
    ["points", [[0, 0, 0]]],
    ["points", [[0, null]]],
    ["boundElements", [{ id: "arrow" }]],
    ["startBinding", {}],
    ["endBinding", { elementId: "node", fixedPoint: [0.5] }],
    ["endBinding", { elementId: "node", gap: null }],
    ["customData", "agent"],
    ["customData", { componentPart: "yes" }],
    ["customData", { author: null }],
    ["roundness", { type: "round" }],
  ])("rejects a malformed %s: %j", (key, value) => {
    expect(() => elementAttribute({ ...core, [key]: value }, key)).toThrow(/Invalid input/);
  });

  test("requires values only for operations that declare the field mandatory", () => {
    expect(elementAttribute(core, "fontSize")).toBeUndefined();
    expect(elementAttribute(undefined, "fontSize")).toBeUndefined();
    expect(() => requiredElementAttribute(core, "fontSize")).toThrow(
      "Missing fontSize on element attribute-test",
    );
    expect(requiredElementAttribute({ ...core, fontSize: 0 }, "fontSize")).toBe(0);
  });
});
