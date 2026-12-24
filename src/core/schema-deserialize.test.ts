import { describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import {
  defaultOnNull,
  exactlyOneByRequiredKeys,
  excludeKnownTags,
  forbidKeys,
  limitIssues,
  preserveCustomPayload,
  requireCompanionKey,
  untaggedFallback,
  wideInt,
} from "./schema-deserialize.js";

describe("excludeKnownTags", () => {
  const catchAll = excludeKnownTags(z.object({ mode: z.string() }), "mode", [
    "form",
    "url",
  ]);

  it("accepts values with a custom tag", () => {
    expect(catchAll.safeParse({ mode: "_vendor" }).success).toBe(true);
  });

  it("rejects values whose tag is reserved by a known variant", () => {
    const result = catchAll.safeParse({ mode: "form" });
    expect(result.success).toBe(false);
    if (!result.success) {
      // The issue names the offending tag and points at the discriminant, so
      // union-level errors (which surface only this issue) stay actionable.
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]).toMatchObject({
        code: "custom",
        path: ["mode"],
      });
      expect(result.error.issues[0].message).toContain('"form"');
    }
  });
});

describe("preserveCustomPayload", () => {
  const inner = z.union([
    z.object({ mode: z.literal("form"), value: z.number() }),
    excludeKnownTags(z.object({ mode: z.string() }), "mode", ["form"]),
  ]);
  const schema = preserveCustomPayload(inner, "mode", ["form"]);

  it("re-attaches unevaluated keys for custom-tagged values", () => {
    const result = schema.parse({ mode: "_vendor", payload: { x: 1 } });
    expect(result).toEqual({ mode: "_vendor", payload: { x: 1 } });
  });

  it("re-attaches payload keys that shadow Object.prototype members", () => {
    // `in`-style presence checks see inherited members; the re-attach must
    // use an own-key check or these vendor keys silently vanish.
    const result = schema.parse(
      JSON.parse('{"mode":"_vendor","constructor":"tag","toString":"x"}'),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(result, "constructor")).toBe(true);
    expect(result.constructor).toBe("tag");
    expect(result.toString).toBe("x");
  });

  it("never re-attaches __proto__", () => {
    const result = schema.parse(
      JSON.parse('{"mode":"_vendor","__proto__":{"polluted":true}}'),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(result, "__proto__")).toBe(false);
    expect((result as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });

  it("does not re-attach keys for known-tagged values", () => {
    const result = schema.parse({ mode: "form", value: 1, extra: "dropped" });
    expect(result).toEqual({ mode: "form", value: 1 });
  });

  it("skips re-attachment when the tag is not a string", () => {
    const lax = preserveCustomPayload(z.object({ other: z.string() }), "mode", [
      "form",
    ]);
    expect(lax.parse({ other: "x", extra: 1 })).toEqual({ other: "x" });
  });

  it("passes non-object values through the inner schema untouched", () => {
    const passthrough = preserveCustomPayload(z.string(), "mode", ["form"]);
    expect(passthrough.parse("plain")).toBe("plain");
  });

  it("parses a value only with the options its tag can match", () => {
    const parsedBy: string[] = [];
    const variant = (mode: string) =>
      z.object({
        mode: z.literal(mode),
        value: z.unknown().transform((value) => {
          parsedBy.push(mode);
          return value;
        }),
      });
    const tagged = preserveCustomPayload(
      z.union([
        variant("a"),
        variant("b"),
        excludeKnownTags(z.object({ mode: z.string() }), "mode", ["a", "b"]),
      ]),
      "mode",
      ["a", "b"],
    );

    tagged.parse({ mode: "b", value: 1 });
    expect(parsedBy).toEqual(["b"]);
  });

  it("rethrows an error thrown by the inner schema", () => {
    const throwing = preserveCustomPayload(
      z.object({ mode: z.string() }).transform(() => {
        throw new Error("transform failed");
      }),
      "mode",
      ["form"],
    );
    expect(() => throwing.parse({ mode: "form" })).toThrow("transform failed");
  });

  it("forwards the inner schema's issues with their paths on failure", () => {
    const result = schema.safeParse({ mode: "form", value: "not-a-number" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
      const paths = result.error.issues.map((issue: z.core.$ZodIssue) =>
        issue.path.join("."),
      );
      expect(paths).toContain("mode");
    }
  });

  it("keeps keys the winning member evaluated, even when salvaged", () => {
    // Keys evaluated by the winning member keep their parsed results; keys
    // only a LOSING member would have salvaged arrive raw. This asymmetry is
    // faithful to the schema's unevaluatedProperties semantics — this test
    // pins it so a change is a conscious decision.
    const salvaging = preserveCustomPayload(
      z.union([
        z.object({ mode: z.literal("form"), meta: z.number().catch(0) }),
        excludeKnownTags(z.object({ mode: z.string() }), "mode", ["form"]),
      ]),
      "mode",
      ["form"],
    );
    expect(salvaging.parse({ mode: "form", meta: "bad" })).toEqual({
      mode: "form",
      meta: 0,
    });
    expect(salvaging.parse({ mode: "_vendor", meta: "raw" })).toEqual({
      mode: "_vendor",
      meta: "raw",
    });
  });
});

describe("defaultOnNull", () => {
  const schema = z.object({
    required: defaultOnNull(z.array(z.string()), () => []),
    optional: defaultOnNull(
      z.record(z.string(), z.string()),
      () => ({}),
    ).optional(),
  });

  it("parses null as the empty value", () => {
    expect(schema.parse({ required: null, optional: null })).toEqual({
      required: [],
      optional: {},
    });
  });

  it("keeps a missing required key an error and a missing optional key absent", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.parse({ required: ["a"] })).toEqual({ required: ["a"] });
  });

  it("still rejects malformed values", () => {
    expect(schema.safeParse({ required: "a" }).success).toBe(false);
  });
});

describe("wideInt", () => {
  it("rejects fractions but not integers beyond the safe range", () => {
    expect(wideInt().safeParse(1.5).success).toBe(false);
    expect(wideInt().parse(-1)).toBe(-1);
    expect(wideInt().parse(2 ** 63)).toBe(2 ** 63);
    expect(wideInt().gte(0).safeParse(-1).success).toBe(false);
  });
});

describe("exactlyOneByRequiredKeys", () => {
  const schema = exactlyOneByRequiredKeys(
    [z.object({ a: z.string() }), z.object({ b: z.number() })],
    [["a"], ["b"]],
  );

  it("selects the variant whose required key is present", () => {
    expect(schema.parse({ a: "x" })).toEqual({ a: "x" });
    expect(schema.parse({ b: 1 })).toEqual({ b: 1 });
  });

  it("rejects values carrying several or no variants' keys", () => {
    expect(schema.safeParse({ a: "x", b: 1 }).success).toBe(false);
    expect(schema.safeParse({ a: 1, b: 1 }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse("a").success).toBe(false);
  });

  it("reports the selected variant's issues", () => {
    const result = schema.safeParse({ a: 1 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toEqual(["a"]);
    }
  });
});

describe("forbidKeys", () => {
  const schema = forbidKeys(z.object({ a: z.string() }), ["b", "c"]);

  it("parses a value that carries none of the forbidden keys", () => {
    expect(schema.parse({ a: "x" })).toEqual({ a: "x" });
    // Other unknown keys are stripped as usual.
    expect(schema.parse({ a: "x", d: 1 })).toEqual({ a: "x" });
    // A key that is `undefined` is not on the wire.
    expect(schema.parse({ a: "x", b: undefined })).toEqual({ a: "x" });
  });

  it("rejects a forbidden key whatever its value", () => {
    for (const value of ["x", 1, null, false, {}]) {
      expect(schema.safeParse({ a: "x", b: value }).success).toBe(false);
    }
    const result = schema.safeParse({ a: "x", b: 1, c: null });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toEqual([
        ["b"],
        ["c"],
      ]);
    }
  });

  it("reports the inner schema's issues with their paths", () => {
    const result = schema.safeParse({ a: 1 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].path).toEqual(["a"]);
    }
    expect(schema.safeParse("a").success).toBe(false);
  });
});

describe("requireCompanionKey", () => {
  const schema = requireCompanionKey(
    z.object({
      sessionId: z.string().nullish(),
      toolCallId: z.string().nullish().catch(undefined),
    }),
    "toolCallId",
    "sessionId",
  );

  it.each([
    {},
    { sessionId: "s" },
    { sessionId: "s", toolCallId: "t" },
    { sessionId: null, toolCallId: null },
    // Not a string, so it asks for no companion.
    { toolCallId: 42 },
  ])("accepts %j", (value) => {
    expect(schema.safeParse(value).success).toBe(true);
  });

  it.each([{ toolCallId: "t" }, { sessionId: null, toolCallId: "t" }])(
    "rejects %j and names the missing key",
    (value) => {
      const result = schema.safeParse(value);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]).toMatchObject({
          code: "custom",
          path: ["sessionId"],
        });
        expect(result.error.issues[0].message).toContain("`toolCallId`");
      }
    },
  );
});

describe("untaggedFallback", () => {
  const fallback = z.object({ value: z.string() });

  it("rejects only the reserved tags of a `not` clause", () => {
    const schema = untaggedFallback(fallback, "type", {
      reserved: ["boolean"],
    });
    // The key is not declared by the fallback, so it is stripped as usual.
    for (const value of [
      { value: "on" },
      { type: "future", value: "on" },
      { type: 7, value: "on" },
      { type: null, value: "on" },
    ]) {
      expect(schema.parse(value)).toEqual({ value: "on" });
    }
    const result = schema.safeParse({ type: "boolean", value: "on" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]).toMatchObject({
        code: "custom",
        path: ["type"],
      });
      expect(result.error.issues[0].message).toContain('"boolean"');
    }
  });

  it("accepts only an omitted key or an allowed tag", () => {
    const schema = untaggedFallback(fallback, "type", { allowed: ["stdio"] });
    for (const value of [
      { value: "on" },
      { type: undefined, value: "on" },
      { type: "stdio", value: "on" },
    ]) {
      expect(schema.parse(value)).toEqual({ value: "on" });
    }
    for (const type of ["http", "future", null, 0, { stdio: null }]) {
      const result = schema.safeParse({ type, value: "on" });
      expect(result.success, JSON.stringify(type)).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]!.path).toEqual(["type"]);
      }
    }
  });

  it("reports the fallback schema's issues with their paths", () => {
    const schema = untaggedFallback(fallback, "type", { allowed: ["stdio"] });
    const result = schema.safeParse({ value: 1 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]!.path).toEqual(["value"]);
    }
  });
});

describe("limitIssues", () => {
  const item = z.object({ name: z.string() });
  const array = z.array(item).min(1);
  const record = z.record(z.string(), item);

  it.each([
    ["a valid array", array, [{ name: "a", extra: 1 }]],
    ["an array with invalid items", array, [{ name: "a" }, { name: 1 }, 2]],
    ["an array that is too short", array, []],
    ["a valid record", record, { a: { name: "a", extra: 1 } }],
    ["a record with invalid values", record, { a: { name: 1 }, b: 2 }],
    ["an array in place of a record", record, [{ name: "a" }]],
  ])("parses %s like the schema it wraps", (_, schema, value) => {
    const input = structuredClone(value);
    const expected = schema.safeParse(value);
    const result = limitIssues(schema).safeParse(input);
    expect(result.data).toEqual(expected.data);
    expect(result.error?.issues).toEqual(expected.error?.issues);
    expect(input).toEqual(value);
  });

  it("stops parsing items after 20 issues", () => {
    const parseItem = vi.fn(() => false);
    const invalid = z.unknown().refine(parseItem);
    const items = Array(1000).fill(0);

    limitIssues(z.array(invalid)).safeParse(items);
    expect(parseItem).toHaveBeenCalledTimes(20);

    limitIssues(z.record(z.string(), invalid)).safeParse({ ...items });
    expect(parseItem).toHaveBeenCalledTimes(40);
  });
});
