import * as z from "zod/v4";

type Fallback<Output> = () => Output;
const skippedItem = Symbol("skippedItem");

/** The number of issues at which `limitIssues` stops parsing items. */
const MAX_COLLECTION_ISSUES = 20;

/**
 * Parses `value` with `schema` for one of the helpers below. On success it
 * returns the parsed value. On failure it adds the issues to `context` and
 * returns `z.NEVER`, so the parse that called the helper reports them. `path`
 * is where `value` sits inside the value that the helper is parsing.
 *
 * It uses the schema's Standard Schema `validate` method instead of
 * `safeParse`. The helpers only need the issues, and from zod 4.6 `validate`
 * returns them without building a `ZodError`. This matters because these
 * parses fail often, even for valid input. A union tries its variants in
 * order, so every variant before the matching one fails.
 */
function parseNested<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
  context: z.core.$RefinementCtx,
  path: PropertyKey[] = [],
): z.output<Schema> {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) {
    // `validate` returns a promise when the schema is async or throws while
    // parsing. The generated schemas never do either. Ignore the promise so
    // it is not reported as an unhandled rejection, and call `parse`, which
    // throws the same error synchronously.
    result.catch(() => {});
    return schema.parse(value);
  }
  if (!result.issues) return result.value;
  for (const issue of result.issues) {
    // zod reports its own issues through `validate`. They have every field of
    // a raw issue except `input`, so add it back.
    context.addIssue({
      ...issue,
      path: [...path, ...(issue.path ?? [])],
      input: value,
    } as z.core.$ZodRawIssue);
  }
  return z.NEVER;
}

/**
 * Limits how many issues an array or record schema reports. Parsing stops at
 * the first item that brings the total to 20 issues, and the later items are
 * not checked. Valid values parse exactly as they do with `schema`.
 *
 * On its own, zod checks every item and keeps every issue. For a long array of
 * invalid items that is slow, and the error is too long to be useful.
 *
 * The generated schemas use this for every array and record whose items can
 * be invalid. `vecSkipError` does not need it, because it discards the issues
 * of each item it skips.
 *
 * @example
 * ```ts
 * const zNames = limitIssues(z.array(z.string()).min(1));
 * ```
 */
export function limitIssues<
  Schema extends z.ZodArray | z.ZodRecord<z.ZodString, z.ZodType>,
>(schema: Schema): z.ZodType<z.output<Schema>, z.input<Schema>> {
  const isArray = schema instanceof z.ZodArray;
  const itemSchema = (isArray ? schema.element : schema.valueType) as z.ZodType;
  // Checks everything except the items, such as the type and `min`. It returns
  // a copy, so the items can be replaced in place.
  const container: z.ZodType = isArray
    ? schema.clone({ ...schema.def, element: z.unknown() })
    : schema.clone({ ...schema.def, valueType: z.unknown() });

  return container.transform((value, context) => {
    const items = value as Record<PropertyKey, unknown>;
    const keys = Array.isArray(value) ? value.keys() : Object.keys(items);
    for (const key of keys) {
      items[key] = parseNested(itemSchema, items[key], context, [key]);
      if (context.issues.length >= MAX_COLLECTION_ISSUES) break;
    }
    return items;
  }) as unknown as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

export function defaultOnError<Schema extends z.ZodType>(
  schema: Schema,
  fallback: Fallback<z.output<Schema>>,
) {
  return schema.catch(fallback as () => never);
}

export function requiredDefaultOnError<Schema extends z.ZodType>(
  schema: Schema,
  fallback: Fallback<z.output<Schema>>,
): z.ZodType<z.output<Schema>, z.input<Schema>> {
  const schemaWithCatch = schema.catch(fallback as () => never);

  return z.unknown().transform((value, context): z.output<Schema> => {
    if (value !== undefined) return schemaWithCatch.parse(value);
    context.addIssue({
      code: "custom",
      message: "Required value is missing",
    });
    return z.NEVER;
  }) as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

/**
 * A wire value's discriminant tag, when present as a string. excludeKnownTags
 * and preserveCustomPayload are always applied as a pair, so what counts as
 * "the tag" is single-sourced here.
 */
function stringTag(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const tag = (value as Record<string, unknown>)[key];
  return typeof tag === "string" ? tag : undefined;
}

/**
 * Restores the JSON Schema `not` semantics of an extensible union's catch-all
 * variant, which the code generator drops: the catch-all formally excludes the
 * known variants' discriminant tags, so a malformed known variant (right tag,
 * wrong payload) must fail validation instead of parsing as a custom variant.
 *
 * When this fires inside a union, zod surfaces only this issue (the catch-all
 * is the closest match), so the message names the offending tag; the known
 * variant's own field-level issues are not available here.
 * TODO: re-run the matching known variant's schema and forward its issues so
 * consumers can see which field actually failed.
 */
export function excludeKnownTags<Schema extends z.ZodType>(
  schema: Schema,
  key: string,
  knownTags: ReadonlyArray<string>,
): Schema {
  return schema.superRefine((value, context) => {
    const tag = stringTag(value, key);
    if (tag !== undefined && knownTags.includes(tag)) {
      context.addIssue({
        code: "custom",
        path: [key],
        message:
          `${key} ${JSON.stringify(tag)} is reserved by a known variant, ` +
          `but the value does not match that variant's schema`,
      });
    }
  });
}

/**
 * Returns the literal value that `option` requires for `key`, if it requires
 * one. A tagged variant is an object with a literal for `key`, or an
 * intersection with one, such as
 * `zContentChunk.and(z.object({ sessionUpdate: z.literal("user_message_chunk") }))`.
 */
function literalTag(option: z.core.$ZodType, key: string): unknown {
  if (option instanceof z.ZodIntersection) {
    return (
      literalTag(option.def.left, key) ?? literalTag(option.def.right, key)
    );
  }
  if (option instanceof z.ZodObject) {
    const field = option.shape[key];
    if (field instanceof z.ZodLiteral) return field.value;
  }
  return undefined;
}

/**
 * Returns a function that picks the schema to parse a value with, given the
 * value's tag for `key`. The tag is `undefined` when the value has no string
 * tag.
 *
 * zod tries a union's options in order, so a value is parsed against every
 * option ahead of the one that matches. For a union, the picked schema keeps
 * only the options that require the value's tag and the options that require
 * no tag, in their original order. An option that requires a different tag
 * can never match, so the result is the same as parsing with the whole union.
 * A value without a string tag, or a schema that is not a union, is parsed
 * with `schema` itself.
 */
function selectOptionsByTag(
  schema: z.ZodType,
  key: string,
): (tag: string | undefined) => z.ZodType {
  if (!(schema instanceof z.ZodUnion)) return () => schema;
  const { options } = schema;
  const tags = options.map((option) => literalTag(option, key));
  const optionsFor = (tag: unknown) =>
    z.union(
      options.filter(
        (_, index) => tags[index] === undefined || tags[index] === tag,
      ),
    );
  const byTag = new Map<unknown, z.ZodType>();
  for (const tag of tags) {
    if (tag !== undefined) byTag.set(tag, optionsFor(tag));
  }
  const untagged = optionsFor(undefined);
  return (tag) => (tag === undefined ? schema : (byTag.get(tag) ?? untagged));
}

/**
 * Restores the `unevaluatedProperties`/`additionalProperties: true` semantics
 * of an extensible union's custom catch-all variant, which the generated
 * object schemas drop: a custom variant's extra properties are its payload,
 * so after a normal (stripping) parse the raw keys the subschemas didn't
 * produce are re-attached. Keys the winning variant evaluated — including
 * invalid values salvaged to defaults — keep their parsed results; keys it
 * did NOT evaluate arrive raw, even ones a losing variant would have salvaged
 * (e.g. a malformed `_meta` on a custom multi-select item).
 *
 * A value is parsed only with the variants its tag can match, as described in
 * `selectOptionsByTag`.
 */
export function preserveCustomPayload<Schema extends z.ZodType>(
  schema: Schema,
  key: string,
  knownTags: ReadonlyArray<string>,
): z.ZodType<z.output<Schema>, z.input<Schema>> {
  const selectOptions = selectOptionsByTag(schema, key);
  return z.unknown().transform((value, context): z.output<Schema> => {
    const tag = stringTag(value, key);
    const parsed = parseNested(selectOptions(tag), value, context);
    if (parsed === z.NEVER) return z.NEVER;
    const output = parsed as Record<string, unknown>;
    if (tag !== undefined && !knownTags.includes(tag)) {
      const raw = value as Record<string, unknown>;
      for (const [property, rawValue] of Object.entries(raw)) {
        // Own-key check: `in` would see inherited Object.prototype members
        // and silently drop payload keys named `constructor`, `toString`,
        // etc. `__proto__` must never be re-attached — the computed
        // assignment would rewrite the output object's prototype.
        if (property === "__proto__") continue;
        if (!Object.hasOwn(output, property)) output[property] = rawValue;
      }
    }
    return output as z.output<Schema>;
  }) as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

// A shared optional discriminator must be salvaged before selecting a union
// branch, not only inside the common-properties half of an intersection.
// Normalize only malformed tags; valid strings still select their own branch,
// so this cannot turn a malformed known payload into a different variant.
export function defaultOnErrorOptionalStringTag<Schema extends z.ZodType>(
  schema: Schema,
  key: string,
) {
  return z.preprocess((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const record = value as Record<string, unknown>;
    const tag = record[key];
    if (tag === undefined || tag === null || typeof tag === "string") {
      return value;
    }
    const normalized = { ...record };
    delete normalized[key];
    return normalized;
  }, schema);
}

export function vecSkipError<ItemSchema extends z.ZodType>(
  itemSchema: ItemSchema,
) {
  return z
    .array(itemSchema.catch(skippedItem as never))
    .transform((items): Array<z.output<ItemSchema>> =>
      items.filter((item) => item !== skippedItem),
    );
}

/**
 * Mirrors serde_with's `DefaultOnNull`: an explicit `null` deserializes as the
 * field's empty value, while every other input — including a missing key — is
 * validated by `schema` unchanged, so a required field still rejects an
 * omitted key.
 */
export function defaultOnNull<Schema extends z.ZodType>(
  schema: Schema,
  empty: Fallback<z.output<Schema>>,
): z.ZodType<z.output<Schema>, z.input<Schema> | null> {
  return z.preprocess(
    (value) => (value === null ? empty() : value),
    schema,
  ) as unknown as z.ZodType<z.output<Schema>, z.input<Schema> | null>;
}

/**
 * A JSON integer for an `i64`/`u64` wire field. Fractions are rejected, but
 * unlike `z.int()` there is no safe-integer bound: a 64-bit peer may send
 * values beyond `Number.MAX_SAFE_INTEGER` (already rounded by `JSON.parse`),
 * and those were accepted before integer checks were emitted.
 */
export function wideInt() {
  return z.number().refine(Number.isInteger, {
    error: "Invalid input: expected int, received number",
  });
}

/**
 * Restores a JSON Schema `propertyNames: { not: ... }` clause, which the code
 * generator drops: the object must not carry any of `keys`, whatever their
 * values. A zod object strips keys it does not declare, so without this a
 * forbidden key is silently discarded (e.g. `toolCallId` on a request-scoped
 * elicitation) or the value parses as a variant the key rules out (e.g.
 * multi-select items with a `type` parsing as the titled form, which has
 * none). A key whose value is `null` or malformed still counts as present, as
 * in the Rust deserializer.
 */
export function forbidKeys<Schema extends z.ZodType>(
  schema: Schema,
  keys: ReadonlyArray<string>,
): z.ZodType<z.output<Schema>, z.input<Schema>> {
  return z.unknown().transform((value, context): z.output<Schema> => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const present = keys.filter(
        (key) => Object.hasOwn(record, key) && record[key] !== undefined,
      );
      if (present.length > 0) {
        for (const key of present) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: `\`${key}\` is not allowed here`,
          });
        }
        return z.NEVER;
      }
    }
    return parseNested(schema, value, context);
  }) as unknown as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

/**
 * Keeps an untagged fallback variant of a union from matching a value that
 * carries a sibling variant's tag. The fallback does not declare `key`, and a
 * zod object strips keys it does not declare, so without this a value with a
 * sibling's tag and a payload that fails that sibling's schema parses as the
 * fallback with the tag dropped.
 *
 * - `reserved` restores a JSON Schema `not` clause, which the code generator
 *   drops: a string tag in the list is rejected. The v1 config setters use it
 *   so that `{ type: "boolean", value: "on" }` is not read as the value ID
 *   "on". Any other tag, and a tag that is not a string, still selects the
 *   fallback.
 * - `allowed` accepts only an omitted `key` or a string in the list. The v1
 *   `McpServer` union uses it so that only an omitted `type` or `"stdio"`
 *   selects the stdio variant. A `null` or non-string `key` is rejected, as
 *   in the Rust deserializer.
 */
export function untaggedFallback<Schema extends z.ZodType>(
  schema: Schema,
  key: string,
  rule:
    { reserved: ReadonlyArray<string> } | { allowed: ReadonlyArray<string> },
): z.ZodType<z.output<Schema>, z.input<Schema>> {
  return z.unknown().transform((value, context): z.output<Schema> => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const tag = (value as Record<string, unknown>)[key];
      const rejected =
        "reserved" in rule
          ? typeof tag === "string" && rule.reserved.includes(tag)
          : tag !== undefined &&
            !(typeof tag === "string" && rule.allowed.includes(tag));
      if (rejected) {
        context.addIssue({
          code: "custom",
          path: [key],
          message:
            "reserved" in rule
              ? `${key} ${JSON.stringify(tag)} is reserved by another ` +
                `variant, but the value does not match that variant's schema`
              : `${key} ${JSON.stringify(tag)} does not select this ` +
                `variant: omit it or use one of ${JSON.stringify(rule.allowed)}`,
        });
        return z.NEVER;
      }
    }
    return parseNested(schema, value, context);
  }) as unknown as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

/**
 * Restores a JSON Schema `if`/`then` pair, which the code generator drops:
 * when `key` is a string, `companion` must be a string too. An `mcp/message`
 * request uses it so that `toolCallId` is never sent without `sessionId`. A
 * `key` that is omitted, `null`, or not a string asks for nothing.
 */
export function requireCompanionKey<Schema extends z.ZodType>(
  schema: Schema,
  key: string,
  companion: string,
): Schema {
  return schema.superRefine((value, context) => {
    if (stringTag(value, key) === undefined) return;
    if (stringTag(value, companion) !== undefined) return;
    context.addIssue({
      code: "custom",
      path: [companion],
      message: `\`${companion}\` is required when \`${key}\` is present`,
    });
  });
}

/**
 * Restores JSON Schema `oneOf` exclusivity for a non-discriminated union of
 * object variants with disjoint required keys (e.g. an elicitation scope:
 * exactly one of `sessionId` / `requestId`). The variant is selected by which
 * required keys are present — a key whose value is `null` or malformed still
 * counts as present, as in the Rust deserializer — and the value is then
 * validated against that variant only. No candidate, or several, fails
 * instead of zod's first-match union silently picking one.
 */
export function exactlyOneByRequiredKeys<
  const Options extends ReadonlyArray<z.ZodType>,
>(
  options: Options,
  requiredKeys: ReadonlyArray<ReadonlyArray<string>>,
): z.ZodType<z.output<Options[number]>, z.input<Options[number]>> {
  if (options.length !== requiredKeys.length) {
    throw new Error("exactlyOneByRequiredKeys: options/keys length mismatch");
  }
  const expected = requiredKeys
    .map((keys) => keys.map((key) => `\`${key}\``).join(" + "))
    .join(" or ");
  return z.unknown().transform((value, context) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      context.addIssue({
        code: "invalid_type",
        expected: "object",
        input: value,
      } as z.core.$ZodRawIssue);
      return z.NEVER;
    }
    const record = value as Record<string, unknown>;
    const candidates = requiredKeys.flatMap((keys, index) =>
      keys.every(
        (key) => Object.hasOwn(record, key) && record[key] !== undefined,
      )
        ? [index]
        : [],
    );
    if (candidates.length !== 1) {
      context.addIssue({
        code: "custom",
        message: `Expected exactly one of ${expected}, found ${candidates.length}`,
      });
      return z.NEVER;
    }
    return parseNested(options[candidates[0]], value, context);
  }) as unknown as z.ZodType<
    z.output<Options[number]>,
    z.input<Options[number]>
  >;
}
