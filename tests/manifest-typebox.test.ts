import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";
import { researchManifest } from "../src/research/manifest";

// @absolutejs/manifest 0.10 validates with typebox 1.x, which recognises a
// schema by an internal marker. A schema built with @sinclair/typebox has the
// same JSON but no marker, so its defaults are skipped and its tools refused.
describe.each([
  ["@absolutejs/rag", manifest],
  ["@absolutejs/rag/research", researchManifest],
])("%s manifest schemas", (_name, subject) => {
  test("settings are a typebox 1.x object", () => {
    expect(Type.IsObject(subject.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x schema", () => {
    const tools = Object.entries(subject.tools ?? {});
    expect(tools.length).toBeGreaterThan(0);
    for (const [name, tool] of tools) {
      expect({
        name,
        typebox1: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox1: true });
    }
  });
});

test("implementation settings are typebox 1.x objects", () => {
  for (const implementation of manifest.implements ?? []) {
    if (implementation.settings === undefined) continue;
    expect({
      factory: implementation.factory,
      typebox1: Type.IsObject(implementation.settings),
    }).toEqual({ factory: implementation.factory, typebox1: true });
  }
});
