import { describe, expect, it } from "vitest";
import {
  isCreatedDiagram,
  isApiFailure,
  isBrowserSession,
  isTemplateList,
  isDiagramPage,
  isLibrary,
  assertBoundary,
} from "@/app/validation.ts";
import { apiErrorMessage } from "@/app/api-error.ts";

const created = { id: "d", key: "k", name: "Diagram" };

describe("small home-route validation boundaries", () => {
  it("preserves valid values and rejects malformed response and local-storage fields", () => {
    expect(isCreatedDiagram({ ...created, extra: { nested: true } })).toBe(true);
    expect(isBrowserSession({ signedIn: false })).toBe(true);
    expect(isBrowserSession({ signedIn: "false" })).toBe(false);
    expect(isTemplateList([{ id: "t", name: "Template", description: "" }])).toBe(true);
    expect(isTemplateList([{ id: "t", name: "Template" }])).toBe(false);
    expect(isDiagramPage({ items: [{ ...created, createdAt: 1 }], nextCursor: null })).toBe(true);
    expect(isDiagramPage({ items: [{ ...created, createdAt: "1" }], nextCursor: null })).toBe(
      false,
    );
    expect(isDiagramPage({ items: [], nextCursor: "page-2" })).toBe(true);
    expect(isDiagramPage({ items: [], nextCursor: false })).toBe(false);
    expect(isDiagramPage({ items: [] })).toBe(false);
    expect(isLibrary([{ ...created, openedAt: 1 }])).toBe(true);
    expect(isLibrary([{ ...created, openedAt: Infinity }])).toBe(false);
    expect(() => assertBoundary({ ...created, key: null }, isCreatedDiagram)).toThrow(TypeError);
  });
  it("retains error text, structured issues, fallback behavior and extra response metadata", () => {
    const payload = {
      success: false,
      error: { name: "ZodError", message: JSON.stringify([{ message: "Required" }]) },
    };

    expect(isApiFailure(payload)).toBe(true);
    expect(apiErrorMessage(payload, "Fallback")).toBe("Required");
    expect(apiErrorMessage({ error: "Server message" }, "Fallback")).toBe("Server message");
    expect(apiErrorMessage({ error: { message: "invalid JSON" } }, "Fallback")).toBe("Fallback");
    expect(apiErrorMessage({ error: "" }, "Fallback")).toBe("Fallback");
  });
});
