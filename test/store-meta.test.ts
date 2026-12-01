// Capability link parsing and the component catalog.
import { describe, expect, it } from "vitest";
import { parseLink } from "@/worker/store.ts";
import { COMPONENTS, componentByKind } from "@/shared/components.ts";

describe("parseLink", () => {
  it("parses full share links", () => {
    expect(parseLink("https://foo.workers.dev/d/abcDEFGH?k=key-123_456")).toEqual({
      id: "abcDEFGH",
      key: "key-123_456",
    });
  });

  it("parses paths, bare pairs and links with extra params", () => {
    expect(parseLink("/d/abcDEFGH?k=secret1")).toEqual({ id: "abcDEFGH", key: "secret1" });
    expect(parseLink("abcDEFGH?k=secret1")).toEqual({ id: "abcDEFGH", key: "secret1" });
    expect(parseLink("/d/abcDEFGH?foo=1&k=secret1")).toEqual({ id: "abcDEFGH", key: "secret1" });
  });

  it("rejects garbage, short ids and missing keys", () => {
    expect(parseLink("hello")).toBeNull();
    expect(parseLink("abc?k=secret1")).toBeNull();
    expect(parseLink("/d/abcDEFGH")).toBeNull();
    expect(parseLink("/d/abcDEFGH?k=")).toBeNull();
  });
});

describe("component catalog", () => {
  it("assigns each component a unique kind", () => {
    const kinds = COMPONENTS.map((c) => c.kind);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it("encodes roles by fill colour", () => {
    expect(componentByKind.get("cache")?.fill).toBe("#ffc9c9");
    expect(componentByKind.get("sql_db")?.fill).toBe("#b2f2bb");
  });
});
