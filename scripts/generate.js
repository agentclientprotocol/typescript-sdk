#!/usr/bin/env node

import { createClient } from "@hey-api/openapi-ts";
import {
  transformers,
  typescript as typescriptPlugin,
  zod as zodPlugin,
} from "@hey-api/openapi-ts/plugins";
import * as fs from "fs/promises";
import { dirname } from "path";
import * as prettier from "prettier";
import ts from "typescript";
import { bindingModules, generateBindings } from "./generate-bindings.js";

const CURRENT_V1_SCHEMA_RELEASE = "schema-v1.39.1";
const CURRENT_V2_SCHEMA_RELEASE = "schema-v2.0.0-beta.9";
const CHECK_GENERATED = process.argv.includes("--check");

// ── Extensible-union pipeline ────────────────────────────────────────────────
// Several schemas model forward compatibility as an "extensible union": known
// const-tagged variants plus a catch-all whose normative `not` clause reserves
// the known tags, and whose `additionalProperties`/`unevaluatedProperties:
// true` makes a custom variant's extra keys its payload. hey-api drops both
// halves of that contract, so this script reconstructs them in stages that
// must be understood together:
//   1. annotateExtensibleUnions reads each `not` clause and stamps
//      x-exclude-known-tags on the catch-all (x- attrs survive into hey-api's
//      IR), translating declared openness into `additionalProperties` so the
//      generated *types* carry the index signature.
//   2. The union/intersection $resolvers wrap the emitted zod validators:
//      excludeKnownTags on the catch-all member (reject malformed known
//      variants) and preserveCustomPayload around each annotated def (keep
//      vendor payloads, and parse a value only with the variants its tag can
//      match). Both helpers live in src/core/schema-deserialize.ts.
//   3. emitExtensibleUnionGuards writes each lane's guards.gen.ts — validated,
//      declaration-merged type guards consumers use to narrow the unions.
//   4. For a lane with `brandUnknownVariants`, brandedTypesSource splits each
//      catch-all in the generated *types* into custom variants under a
//      `_`-prefixed tag and `UnknownVariant`s, which only received values
//      have. A value you build then cannot pass a malformed known variant as
//      the catch-all, while received values pass on unchanged.
// Drift protection, each assertion guarding a different failure mode:
//   - The lane's expectedExtensibleUnions list (below): detection missed a
//     union in the raw schema, or found an unexpected one.
//   - The marker-count checks in main(): the annotation was lost in hey-api's
//     IR, or a resolver misfired on a member it shouldn't touch.
//   - The guards re-export test in src/v1/acp.test.ts: a generated guard isn't
//     reachable from the package entry.
// Five further parsing rules are reconstructed the same way and guarded by
// call-site counts in generateSchema: x-deserialize-default-on-null
// properties (defaultOnNull; see countDefaultOnNullProperties),
// non-discriminated `oneOf`s (exactlyOneByRequiredKeys; see
// annotateOneOfUnions), `propertyNames: { not }` clauses (forbidKeys; see
// annotateForbiddenKeys), untagged fallback variants that must not match a
// sibling's tag (untaggedFallback; see annotateUntaggedFallbacks), and
// `if`/`then` pairs that make one string key require another
// (requireCompanionKey; see annotateCompanionKeys).
// The resolvers also wrap arrays and records in limitIssues, so that parsing
// stops early when many items are invalid. generateSchema fails if one is left
// unwrapped.
const V1_EXTENSIBLE_UNIONS = [
  "CreateElicitationRequest",
  "CreateElicitationResponse",
  "ElicitationPropertySchema",
  "IdleStateUpdate",
  "MultiSelectItems",
  "StateUpdate",
];

const V1_UNSTABLE_EXTENSIBLE_UNIONS = [...V1_EXTENSIBLE_UNIONS, "CursorAnchor"];

// Untagged fallback variants whose rule the schema does not state, by def
// name (see annotateUntaggedFallbacks). The v1 `McpServer` union ends in an
// untagged stdio variant. The schema lets it match any object, so an `http`
// server with a malformed `url` and a `command` would parse as a stdio server
// and the Agent would launch that command. As in the Rust deserializer since
// schema crate 1.22.0, only an omitted `type` or `"stdio"` selects it.
const V1_UNSTATED_UNTAGGED_FALLBACKS = {
  McpServer: { key: "type", rule: { allowed: ["stdio"] } },
};

const V2_EXTENSIBLE_UNIONS = [
  "AuthMethod",
  "AvailableCommand",
  "AvailableCommandInput",
  "BackgroundWork",
  "ContentBlock",
  "CreateElicitationRequest",
  "CreateElicitationResponse",
  "DiffChange",
  "ElicitationPropertySchema",
  "IdleStateUpdate",
  "InitialSessionConfigOption",
  "McpServer",
  "MultiSelectItems",
  "PlanUpdateContent",
  "ReplayFrom",
  "RequestPermissionOutcome",
  "RequestPermissionSubject",
  "SessionConfigOption",
  "SessionUpdate",
  "SetSessionConfigOptionRequest",
  "StateUpdate",
  "ToolCallContent",
];

const V2_UNSTABLE_EXTENSIBLE_UNIONS = [...V2_EXTENSIBLE_UNIONS, "CursorAnchor"];

const SCHEMA_CONFIGS = [
  {
    name: "v1",
    schemaPath: "./schema/v1/schema.json",
    metadataPath: "./schema/v1/meta.json",
    outputDir: "./src/v1/schema",
    stagingDir: "./src/v1/.schema-staging",
    previousDir: "./src/v1/.schema-previous",
    schemaDeserializeImport: "../../core/schema-deserialize.js",
    expectedExtensibleUnions: V1_EXTENSIBLE_UNIONS,
    unstatedUntaggedFallbacks: V1_UNSTATED_UNTAGGED_FALLBACKS,
    openApiVersion: "1.0.0",
    releaseTag: CURRENT_V1_SCHEMA_RELEASE,
    bindingsDir: "./src/v1",
  },
  {
    name: "v1-unstable",
    unstable: true,
    schemaPath: "./schema/v1/schema.unstable.json",
    metadataPath: "./schema/v1/meta.unstable.json",
    outputDir: "./src/v1/unstable/schema",
    stagingDir: "./src/v1/.schema-unstable-staging",
    previousDir: "./src/v1/.schema-unstable-previous",
    schemaDeserializeImport: "../../../core/schema-deserialize.js",
    expectedExtensibleUnions: V1_UNSTABLE_EXTENSIBLE_UNIONS,
    unstatedUntaggedFallbacks: V1_UNSTATED_UNTAGGED_FALLBACKS,
    openApiVersion: "1.0.0",
    releaseTag: CURRENT_V1_SCHEMA_RELEASE,
  },
  {
    name: "v2",
    schemaPath: "./schema/v2/schema.json",
    metadataPath: "./schema/v2/meta.json",
    outputDir: "./src/v2/schema",
    stagingDir: "./src/v2/.schema-staging",
    previousDir: "./src/v2/.schema-previous",
    schemaDeserializeImport: "../../core/schema-deserialize.js",
    expectedExtensibleUnions: V2_EXTENSIBLE_UNIONS,
    brandUnknownVariants: true,
    openApiVersion: "2.0.0",
    releaseTag: CURRENT_V2_SCHEMA_RELEASE,
    bindingsDir: "./src/v2",
  },
  {
    name: "v2-unstable",
    unstable: true,
    schemaPath: "./schema/v2/schema.unstable.json",
    metadataPath: "./schema/v2/meta.unstable.json",
    outputDir: "./src/v2/unstable/schema",
    stagingDir: "./src/v2/.schema-unstable-staging",
    previousDir: "./src/v2/.schema-unstable-previous",
    schemaDeserializeImport: "../../../core/schema-deserialize.js",
    expectedExtensibleUnions: V2_UNSTABLE_EXTENSIBLE_UNIONS,
    brandUnknownVariants: true,
    openApiVersion: "2.0.0",
    releaseTag: CURRENT_V2_SCHEMA_RELEASE,
  },
];

// The x- attribute recording a catch-all variant's `not` exclusion; x-
// attributes survive into hey-api's IR, where the union resolver reads it.
// Declared before `await main()` below — anything main() calls must already
// be initialized.
const EXCLUDE_KNOWN_TAGS_ATTR = "x-exclude-known-tags";
const OPEN_OBJECT_ATTR = "x-acp-open-object";
// The x- attribute recording, on each variant of a non-discriminated `oneOf`,
// the required keys that select it (see annotateOneOfUnions).
const ONE_OF_KEYS_ATTR = "x-acp-one-of-required-keys";
// The x- attribute recording the keys an object's `propertyNames: { not }`
// clause forbids (see annotateForbiddenKeys).
const FORBIDDEN_KEYS_ATTR = "x-acp-forbidden-keys";
// The x- attribute recording, on an untagged fallback variant, the tag key
// of its siblings and which values of it the fallback must not match (see
// annotateUntaggedFallbacks).
const UNTAGGED_FALLBACK_ATTR = "x-acp-untagged-fallback";
// The x- attribute recording an object's `if`/`then` pair as the key that
// requires a companion key (see annotateCompanionKeys).
const COMPANION_KEY_ATTR = "x-acp-companion-key";
// Defs whose `if`/`then` this script leaves unreconstructed, each with the
// reason. Any other `if`/`then` must have the shape annotateCompanionKeys
// supports, or generation fails.
const UNRECONSTRUCTED_CONDITIONALS = new Map([
  [
    // `data` is required when `code` is -32022. The SDK does not parse
    // received errors with zError, and builds that `data` itself in
    // RequestError.unsupportedProtocolVersion (src/core/jsonrpc.ts).
    "Error",
    `{"properties":{"code":{"const":-32022}}}`,
  ],
]);
// The constant that pins each catch-all tag in the types pass of a lane with
// `brandUnknownVariants` (see brandedTypesSource).
const CATCH_ALL_TAG_MARKER = "__ACP_CATCH_ALL_TAG__";
// Declared in the types of a lane with `brandUnknownVariants`.
const UNKNOWN_VARIANT_DECLARATION = `
declare const unknownVariant: unique symbol;

/**
 * A variant of an extensible union that this SDK does not know, as received
 * from a peer, for example one added by a newer ACP version.
 *
 * Only received values have this type. A value you build is a known variant,
 * checked field by field, or a custom variant whose tag starts with \`_\`, so
 * a misspelled or missing field on a known variant is a compile error.
 * Received values keep the type, so passing them on needs no conversion. The
 * brand exists only in the types.
 *
 * @experimental
 */
export type UnknownVariant<T> = T & { readonly [unknownVariant]: true };
`;

await main();

async function main() {
  if (!process.argv.includes("--skip-download")) {
    for (const config of SCHEMA_CONFIGS) {
      await downloadSchemas(config);
    }
  }

  for (const config of SCHEMA_CONFIGS) {
    await generateSchema(config, CHECK_GENERATED);
  }

  for (const config of SCHEMA_CONFIGS.filter((lane) => lane.bindingsDir)) {
    const schema = JSON.parse(await fs.readFile(config.schemaPath, "utf8"));
    const metadata = JSON.parse(await fs.readFile(config.metadataPath, "utf8"));
    for (const name of bindingModules) {
      const bindingsSource = `${config.bindingsDir}/${name}.ts`;
      const bindingsPath = `${config.bindingsDir}/stable/${name}.ts`;
      const template = await fs.readFile(bindingsSource, "utf8");
      const bindings = await formatStable(
        generateBindings(ts, template, schema.$defs, metadata, {
          ...config,
          bindingsSource,
          bindingsPath,
        }),
      );
      if (CHECK_GENERATED) {
        if ((await fs.readFile(bindingsPath, "utf8")) !== bindings) {
          throw new Error(
            `[${config.name}] ${bindingsPath} is stale. Run npm run generate.`,
          );
        }
      } else {
        await fs.mkdir(dirname(bindingsPath), { recursive: true });
        await fs.writeFile(bindingsPath, bindings);
      }
    }
  }
}

async function generateSchema(config, checkGenerated) {
  const metadata = JSON.parse(await fs.readFile(config.metadataPath, "utf8"));

  const schemaSrc = await fs.readFile(config.schemaPath, "utf8");
  const jsonSchema = JSON.parse(
    schemaSrc.replaceAll("#/$defs/", "#/components/schemas/"),
  );
  assertMetadataMatchesSchema(
    metadata,
    jsonSchema.$defs,
    config.name,
    Number.parseInt(config.openApiVersion, 10),
  );
  addExperimentalTags(jsonSchema);
  stripAnyOfDiscriminators(jsonSchema);
  // Before annotateExtensibleUnions, which would otherwise read each of these
  // `not` clauses as the catch-all of an extensible union.
  const untaggedFallbacks = annotateUntaggedFallbacks(
    jsonSchema.$defs,
    config.name,
    config.unstatedUntaggedFallbacks ?? {},
  );
  const companionKeyObjects = annotateCompanionKeys(
    jsonSchema.$defs,
    config.name,
  );
  const defExclusions = annotateExtensibleUnions(jsonSchema.$defs);
  const anyValueUnions = annotateAnyValueUnions(jsonSchema.$defs, config.name);
  annotateOpenObjects(jsonSchema.$defs);
  const exclusiveOneOfs = annotateOneOfUnions(jsonSchema.$defs, config.name);
  const forbiddenKeyObjects = annotateForbiddenKeys(
    jsonSchema.$defs,
    config.name,
  );
  const defaultOnNullProperties = countDefaultOnNullProperties(
    jsonSchema.$defs,
    config.name,
  );
  const schemaDefs = jsonSchema.$defs;
  // Copied before the main pass, which may rewrite the schemas it reads.
  const typesDefs = config.brandUnknownVariants
    ? structuredClone(schemaDefs)
    : undefined;

  // Generate into a staging directory and swap into place only after every
  // step (including the drift assertions below) has succeeded: hey-api wipes
  // its output directory at the start of a run, so generating in place would
  // leave the schema output wiped or half-written whenever anything here throws.
  const schemaDir = config.outputDir;
  const stagingDir = config.stagingDir;
  const previousDir = config.previousDir;
  // Belt-and-braces: hey-api's default clean also wipes its output directory;
  // this covers leftovers if that default ever changes.
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.rm(previousDir, { recursive: true, force: true });

  await createClient({
    input: {
      openapi: "3.1.0",
      info: {
        title: "Agent Client Protocol",
        version: config.openApiVersion,
      },
      components: {
        schemas: jsonSchema.$defs,
      },
    },
    // No prettier postProcess: the spawned CLI would skip the staging dir
    // (it is .prettierignore'd so a failed run's leftovers don't break
    // format:check); formatStable below formats every file instead.
    output: {
      path: stagingDir,
    },
    plugins: [
      zodPlugin({
        compatibilityVersion: 4,
        // ACP date-time values stay as RFC 3339 wire strings. Offsets are
        // valid RFC 3339 and must be accepted alongside the UTC `Z` suffix.
        dates: { offset: true },
        $resolvers: createDeserializationResolvers(
          defExclusions,
          anyValueUnions,
          config.schemaDeserializeImport,
        ),
      }),
      transformers({ bigInt: false, dates: false }),
      typescriptPlugin(),
    ],
  });

  const zodPath = `${stagingDir}/zod.gen.ts`;
  const zodSrc = await fs.readFile(zodPath, "utf8");
  // Explain how the SDK handles extra fields on custom variants.
  let zodDocs = updateDocs(zodSrc, schemaDefs);
  for (const [name, exclusion] of defExclusions) {
    zodDocs = appendDocNote(
      zodDocs,
      `export const z${name} =`,
      `If the SDK does not recognize \`${exclusion.key}\`, it preserves the variant's\n` +
        `extra fields without validating them. Check those fields before use.`,
    );
  }
  for (const name of anyValueUnions) {
    zodDocs = appendDocNote(
      zodDocs,
      `export const z${name} =`,
      `Accepts any value and returns it as received. The schema's\n` +
        `variants describe the shapes ACP defines but reject no value.`,
    );
  }
  const zod = await formatStable(zodDocs);
  // The resolvers apply the catch-all exclusions and payload preservation
  // annotated from the schema's `not` clauses. Too few means the annotation
  // was lost in hey-api's IR (the union silently reverts to accepting
  // malformed known variants as custom); too many means a resolver misfired
  // on a member it shouldn't touch. Both directions fail here.
  for (const marker of ["excludeKnownTags", "preserveCustomPayload"]) {
    const found = (zod.match(new RegExp(`${marker}\\(`, "g")) ?? []).length;
    if (found !== config.expectedExtensibleUnions.length) {
      throw new Error(
        `[${config.name}] Expected exactly ${config.expectedExtensibleUnions.length} ` +
          `${marker} call sites in zod.gen.ts, found ${found}; the resolvers' ` +
          `extensible-union handling may have drifted from the schema`,
      );
    }
  }
  // Each hinted property / exclusive oneOf / forbidden-key object / untagged
  // fallback / companion-key object in the raw schema must surface as exactly
  // one helper call: fewer means a hint was lost in hey-api's IR (the
  // validator silently reverts to rejecting `null`, to a first-match union,
  // to stripping a forbidden key, to a fallback that matches a sibling's tag,
  // or to accepting a key without its companion); more means a resolver
  // applied it somewhere it doesn't belong.
  for (const [marker, expected] of [
    ["defaultOnNull", defaultOnNullProperties],
    ["exactlyOneByRequiredKeys", exclusiveOneOfs],
    ["forbidKeys", forbiddenKeyObjects],
    ["untaggedFallback", untaggedFallbacks],
    ["requireCompanionKey", companionKeyObjects],
  ]) {
    const found = (zod.match(new RegExp(`\\b${marker}\\(`, "g")) ?? []).length;
    if (found !== expected) {
      throw new Error(
        `[${config.name}] Expected exactly ${expected} ${marker} call sites ` +
          `in zod.gen.ts, found ${found}; the resolvers' handling may have ` +
          `drifted from the schema`,
      );
    }
  }
  // A def recorded by annotateAnyValueUnions that is not `z.unknown()` is a
  // zod union again, which strips keys from the objects it accepts.
  for (const name of anyValueUnions) {
    if (!zod.includes(`export const z${name} = z.unknown();`)) {
      throw new Error(
        `[${config.name}] Expected z${name} to be z.unknown() in zod.gen.ts; ` +
          `the union resolver's handling may have drifted from the schema`,
      );
    }
  }
  // Every array and record needs limitIssues, except a record of unknown values,
  // whose items are never invalid.
  const unlimited = zod.match(
    /(?<!limitIssues\(\s*)z\.(array|record)\((?!z\.string\(\), z\.unknown\(\)\)).*/g,
  );
  if (unlimited) {
    throw new Error(
      `[${config.name}] Expected limitIssues around these schemas in ` +
        `zod.gen.ts:\n  ${unlimited.join("\n  ")}`,
    );
  }
  await fs.writeFile(zodPath, zod);

  const tsPath = `${stagingDir}/types.gen.ts`;
  const tsSrc = typesDefs
    ? await brandedTypesSource(config, typesDefs)
    : await fs.readFile(tsPath, "utf8");
  const ts = await formatStable(
    updateDocs(
      tsSrc.replace(
        `export type ClientOptions`,
        `// eslint-disable-next-line @typescript-eslint/no-unused-vars\ntype ClientOptions`,
      ),
      schemaDefs,
    ),
  );
  await fs.writeFile(tsPath, ts);

  // Always write the file: the staging swap replaces the whole directory, so
  // skipping the write here would silently delete guards.gen.ts.
  const unions = detectExtensibleUnions(
    schemaDefs,
    config.expectedExtensibleUnions,
    config.name,
    config.brandUnknownVariants === true,
  );
  const guards = await formatStable(
    emitExtensibleUnionGuards(unions, config.schemaDeserializeImport),
  );
  await fs.writeFile(`${stagingDir}/guards.gen.ts`, guards);

  const meta = `export const AGENT_METHODS = ${JSON.stringify(metadata.agentMethods, null, 2)} as const;

export const CLIENT_METHODS = ${JSON.stringify(metadata.clientMethods, null, 2)} as const;

export const PROTOCOL_METHODS = ${JSON.stringify(metadata.protocolMethods, null, 2)} as const;
${
  metadata.proxyMethods
    ? `
/**
 * Methods a conductor exchanges with the proxies in a proxy chain. The SDK
 * generates their types but does not route them through the agent or client
 * APIs.
 */
export const PROXY_METHODS = ${JSON.stringify(metadata.proxyMethods, null, 2)} as const;
`
    : ""
}
export const PROTOCOL_VERSION = ${metadata.version};
`;
  const indexPath = `${stagingDir}/index.ts`;
  const indexSrc = await fs.readFile(indexPath, "utf8");
  await fs.writeFile(
    indexPath,
    await formatStable(`${indexSrc.replace(/\s*ClientOptions,/, "")}\n${meta}`),
  );

  if (checkGenerated) {
    const drift = await compareGeneratedDirectories(schemaDir, stagingDir);
    await fs.rm(stagingDir, { recursive: true, force: true });
    if (drift.length > 0) {
      throw new Error(
        `[${config.name}] Generated sources are stale:\n` +
          `${drift.map((change) => `  ${change}`).join("\n")}\n` +
          "Run `npm run generate -- --skip-download` and commit the result.",
      );
    }
    return;
  }

  // Rename-aside swap: a valid schema output exists at every instant, so an
  // interruption strands at worst an ignored dot-directory, never a missing
  // schema. (ENOENT: a fresh checkout may have no schema dir to set aside.)
  await fs.mkdir(dirname(schemaDir), { recursive: true });
  await fs.rename(schemaDir, previousDir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  await fs.rename(stagingDir, schemaDir);
  await fs.rm(previousDir, { recursive: true, force: true });
}

function assertMetadataMatchesSchema(
  metadata,
  schemaDefs,
  lane,
  expectedVersion,
) {
  if (metadata.version !== expectedVersion) {
    throw new Error(
      `[${lane}] Expected metadata protocol version ${expectedVersion}, ` +
        `found ${JSON.stringify(metadata.version)}`,
    );
  }

  // `proxy` methods (`proxy/initialize`, `proxy/successor`) are exchanged
  // between a conductor and the proxies in a chain. They are in neither the
  // agent nor the client unions, and the SDK only generates their types and
  // the PROXY_METHODS constant. Stable metadata has no `proxyMethods`, which
  // must then match an empty set.
  const schemaMethods = {
    agent: new Set(),
    client: new Set(),
    protocol: new Set(),
    proxy: new Set(),
  };
  for (const [name, schema] of Object.entries(schemaDefs)) {
    const method = schema["x-method"];
    const side = schema["x-side"];
    if (method === undefined) continue;
    if (typeof method !== "string") {
      throw new Error(
        `[${lane}] ${name} has a non-string x-method: ${JSON.stringify(method)}`,
      );
    }

    if (side === "both") {
      schemaMethods.agent.add(method);
      schemaMethods.client.add(method);
    } else if (side in schemaMethods) {
      schemaMethods[side].add(method);
    } else {
      throw new Error(
        `[${lane}] ${name} has x-method ${JSON.stringify(method)} but an ` +
          `unsupported x-side: ${JSON.stringify(side)}`,
      );
    }
  }

  const metadataMethods = {
    agent: metadataMethodSet(metadata.agentMethods, lane, "agentMethods"),
    client: metadataMethodSet(metadata.clientMethods, lane, "clientMethods"),
    protocol: metadataMethodSet(
      metadata.protocolMethods,
      lane,
      "protocolMethods",
    ),
    proxy: metadataMethodSet(metadata.proxyMethods ?? {}, lane, "proxyMethods"),
  };

  const routedProxyMethods = [...schemaMethods.proxy].filter(
    (method) =>
      schemaMethods.agent.has(method) || schemaMethods.client.has(method),
  );
  if (routedProxyMethods.length > 0) {
    throw new Error(
      `[${lane}] proxy methods also appear on the agent or client side: ` +
        routedProxyMethods.sort().join(", "),
    );
  }

  for (const side of Object.keys(schemaMethods)) {
    const missing = [...schemaMethods[side]]
      .filter((method) => !metadataMethods[side].has(method))
      .sort();
    const extra = [...metadataMethods[side]]
      .filter((method) => !schemaMethods[side].has(method))
      .sort();
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `[${lane}] ${side} method metadata does not match schema x-methods.` +
          `${missing.length > 0 ? `\n  missing: ${missing.join(", ")}` : ""}` +
          `${extra.length > 0 ? `\n  extra: ${extra.join(", ")}` : ""}`,
      );
    }
  }
}

function metadataMethodSet(value, lane, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`[${lane}] Metadata ${field} must be an object`);
  }
  const methods = Object.values(value);
  if (!methods.every((method) => typeof method === "string")) {
    throw new Error(`[${lane}] Metadata ${field} values must all be strings`);
  }
  if (new Set(methods).size !== methods.length) {
    throw new Error(`[${lane}] Metadata ${field} contains duplicate methods`);
  }
  return new Set(methods);
}

async function compareGeneratedDirectories(expectedDir, generatedDir) {
  const expected = await readDirectoryFiles(expectedDir);
  const generated = await readDirectoryFiles(generatedDir);
  const paths = [...new Set([...expected.keys(), ...generated.keys()])].sort();
  const drift = [];

  for (const path of paths) {
    if (!expected.has(path)) {
      drift.push(`added: ${path}`);
    } else if (!generated.has(path)) {
      drift.push(`removed: ${path}`);
    } else if (!expected.get(path).equals(generated.get(path))) {
      drift.push(`changed: ${path}`);
    }
  }

  return drift;
}

async function readDirectoryFiles(root, relative = "") {
  const files = new Map();
  const entries = await fs.readdir(`${root}/${relative}`, {
    withFileTypes: true,
  });

  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [childPath, contents] of await readDirectoryFiles(
        root,
        path,
      )) {
        files.set(childPath, contents);
      }
    } else if (entry.isFile()) {
      files.set(path, await fs.readFile(`${root}/${path}`));
    } else {
      throw new Error(
        `Unsupported generated filesystem entry: ${root}/${path}`,
      );
    }
  }

  return files;
}

// Formats until prettier reaches a fixed point. Prettier's member-chain
// heuristic keeps chains that arrive pre-broken, so formatting hey-api's raw
// output once can produce a string that `prettier --check` would still
// reformat; one more pass converges.
async function formatStable(source) {
  let current = source;
  for (let i = 0; i < 3; i++) {
    const formatted = await prettier.format(current, { parser: "typescript" });
    if (formatted === current) return formatted;
    current = formatted;
  }
  throw new Error(
    "prettier did not reach a formatting fixed point after 3 passes; " +
      "the generated output would fail format:check",
  );
}

/**
 * Downloads a file from a URL to a local path
 * @param {string} url - The URL to download from
 * @param {string} outputPath - The local path to save the file
 */
async function downloadFile(url, outputPath) {
  await fs.mkdir(dirname(outputPath), { recursive: true });

  const response = await fetch(url);

  if (response.status === 302 || response.status === 301) {
    // Follow redirects
    await downloadFile(response.headers.location, outputPath);
    return;
  }

  if (response.status !== 200) {
    throw new Error(`Failed to download ${url}: ${response.status}`);
  }

  await fs.writeFile(outputPath, response.body);
}

/**
 * Downloads one protocol version's schema files from a GitHub release.
 * @param {object} config - The schema generation configuration.
 */
async function downloadSchemas(config) {
  const baseUrl = `https://github.com/agentclientprotocol/agent-client-protocol/releases/download/${config.releaseTag}`;
  const suffix = config.unstable ? ".unstable" : "";
  const files = [
    { url: `${baseUrl}/schema${suffix}.json`, path: config.schemaPath },
    { url: `${baseUrl}/meta${suffix}.json`, path: config.metadataPath },
  ];

  console.log(
    `Downloading ${config.name} schemas from release ${config.releaseTag}...`,
  );

  for (const file of files) {
    await downloadFile(file.url, file.path);
  }

  console.log(`${config.name} schema files downloaded successfully\n`);
}

function updateDocs(src, schemaDefs) {
  let result = src;

  // Inject missing doc comments from schema descriptions.
  // The code generator drops JSDoc for types that produce intersection types
  // (schemas using oneOf/anyOf combined with properties).
  if (schemaDefs) {
    for (const [name, def] of Object.entries(schemaDefs)) {
      if (!def.description) continue;

      result = injectDocIfMissing(
        result,
        `export type ${name} =`,
        def.description,
      );
      result = injectDocIfMissing(
        result,
        `export const z${name} =`,
        def.description,
      );
    }
  }

  return result;
}

// Pre-order recursive walk over a JSON schema document (objects and arrays).
function walkSchema(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) walkSchema(item, visit);
    return;
  }
  if (!value || typeof value !== "object") return;
  visit(value);
  for (const child of Object.values(value)) walkSchema(child, visit);
}

function addExperimentalTags(value) {
  walkSchema(value, (node) => {
    if (
      typeof node.description === "string" &&
      node.description.includes("**UNSTABLE**") &&
      !node.description.includes("@experimental")
    ) {
      node.description += "\n\n@experimental";
    }
  });
}

// hey-api treats `anyOf` + `discriminator` (without a `mapping`) as the OpenAPI
// allOf-inheritance pattern: any schema that references the discriminated schema
// via `allOf` gets the discriminator property injected with the *referencing*
// schema's name as its value (e.g. `CreateElicitationRequest & { mode?: "AgentRequest" }`),
// which breaks both the generated types and the Zod validators. The discriminator
// is redundant for these schemas — their variants carry inline `const` tags — so
// drop it before generation.
function stripAnyOfDiscriminators(value) {
  walkSchema(value, (node) => {
    if (node.anyOf && node.discriminator) {
      delete node.discriminator;
    }
  });
}

// hey-api strips extra keys from open objects with named properties, including
// inner MCP errors. Preserve explicit openness in its IR so Zod retains those
// payload extensions.
// Extensible-union catch-all variants preserve keys around the whole def;
// doing so inside an intersection would conflict with sibling field salvage.
function annotateOpenObjects(value) {
  walkSchema(value, (node) => {
    if (
      node.additionalProperties === true &&
      node.properties &&
      Object.keys(node.properties).length > 0 &&
      !node[EXCLUDE_KNOWN_TAGS_ATTR]
    ) {
      node[OPEN_OBJECT_ATTR] = true;
    }
  });
}

// A union whose last `anyOf` variant has no constraints (the v2 `ErrorData`
// ends in `{ "title": "Other" }`) accepts every value, so its other variants
// only describe shapes and never reject one. zod's union still tries them
// first, and an object variant strips the keys it does not declare: custom
// error data such as `{ errorKind: "rate_limit" }` matched
// `QuotaExceededErrorData`, whose fields are all optional, and parsed as `{}`.
// The Rust schema crate keeps such a value as raw JSON. Record each such def
// for the union resolver, which emits `z.unknown()` for it; the generated
// types keep the variants. A variant like that anywhere other than last in
// the `anyOf` of a named def fails generation. Returns the def names for the
// drift check.
function annotateAnyValueUnions(schemaDefs, lane) {
  const names = new Set();
  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      const variants = node.anyOf ?? node.oneOf;
      if (!Array.isArray(variants) || !variants.some(acceptsAnyValue)) return;
      if (
        node !== def ||
        variants !== def.anyOf ||
        variants.findIndex(acceptsAnyValue) !== variants.length - 1
      ) {
        throw new Error(
          `[${lane}] ${path}: unsupported union with a variant that accepts ` +
            `any value; expected it as the last anyOf variant of a named def`,
        );
      }
      names.add(name);
    });
  }
  return names;
}

// Whether a schema accepts every value: it has no keyword besides its title
// and description.
function acceptsAnyValue(schema) {
  return (
    schema !== null &&
    typeof schema === "object" &&
    Object.keys(schema).every((key) => key === "title" || key === "description")
  );
}

// JSON Schema `oneOf` requires exactly one branch to match, but hey-api emits
// it as zod's first-match `z.union`, so a value matching several branches
// silently parses as the first. Discriminated `oneOf`s (string enums, or
// variants const-tagged on a shared required key) are exclusive by
// construction and keep the plain union. The only other shape the schemas use
// is a union of object variants told apart by disjoint required keys (the v2
// elicitation scope: exactly one of `sessionId` / `requestId`). Stamp each of
// those variants with its selecting keys; the union resolver then emits
// exactlyOneByRequiredKeys, which selects by key presence like the Rust
// deserializer — so a value carrying both keys, or one malformed key and one
// valid key, is rejected rather than parsed as whichever branch matches.
// Any other `oneOf` shape fails generation instead of silently degrading.
// Returns the number of stamped unions for the call-site drift check.
function annotateOneOfUnions(schemaDefs, lane) {
  let count = 0;
  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      const variants = node.oneOf;
      if (!Array.isArray(variants)) return;
      if (isDiscriminatedOneOf(variants)) return;

      const keySets = variants.map((variant) =>
        requiredKeysOf(variant, schemaDefs),
      );
      const seen = new Set();
      for (const keys of keySets) {
        if (keys.length === 0 || keys.some((key) => seen.has(key))) {
          throw new Error(
            `[${lane}] ${path}: unsupported oneOf shape; its variants are ` +
              `neither discriminated nor selected by disjoint required keys ` +
              `(${JSON.stringify(keySets)})`,
          );
        }
        for (const key of keys) seen.add(key);
      }
      variants.forEach((variant, index) => {
        variant[ONE_OF_KEYS_ATTR] = keySets[index];
      });
      count += 1;
    });
  }
  return count;
}

// JSON Schema `propertyNames: { not: { const | enum } }` forbids an object from
// carrying the named keys at all, whatever their values. The v2 schema uses
// it where a key's presence selects a different shape: a request-scoped
// elicitation has no `sessionId` or `toolCallId`, a session-scoped one has no
// `requestId`, and the titled multi-select items form has no `type`. hey-api
// drops the keyword and zod objects strip unknown keys, so without this a
// forbidden key is silently discarded (`{ requestId, toolCallId }` parses as
// request-scoped) or a malformed known variant falls through to the untagged
// one (`{ type: "string", anyOf }` parses as titled items). Record the
// forbidden keys as an x- attribute for the object resolver, which wraps the
// object in forbidKeys. Any other `propertyNames` shape fails generation
// instead of silently degrading. Returns the number of annotated objects for
// the call-site drift check.
function annotateForbiddenKeys(schemaDefs, lane) {
  let count = 0;
  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      if (!Object.hasOwn(node, "propertyNames")) return;
      const not = node.propertyNames?.not;
      const keys =
        typeof not?.const === "string"
          ? [not.const]
          : Array.isArray(not?.enum) &&
              not.enum.every((key) => typeof key === "string")
            ? not.enum
            : undefined;
      const declared = Object.keys(node.properties ?? {});
      if (
        !keys ||
        keys.length === 0 ||
        Object.keys(node.propertyNames).length !== 1 ||
        node.type !== "object" ||
        declared.length === 0 ||
        keys.some((key) => declared.includes(key))
      ) {
        throw new Error(
          `[${lane}] ${path}: unsupported propertyNames shape; expected ` +
            `{ not: { const } } or { not: { enum } } naming keys that an ` +
            `object with declared properties does not define ` +
            `(${JSON.stringify(node.propertyNames)})`,
        );
      }
      node[FORBIDDEN_KEYS_ATTR] = [...keys].sort();
      delete node.propertyNames;
      count += 1;
    });
  }
  return count;
}

// A union can end in an untagged fallback: a variant that does not declare
// its siblings' tag key at all, so that a value without the tag still parses.
// It must not match a value that carries a sibling's tag but fails that
// sibling's schema. zod objects strip unknown keys, so the fallback would
// accept such a value and drop the tag.
//
// The v1 config setters state the rule in the schema: `{ type: "boolean",
// value: boolean }` or the untagged `{ value: <id> }`, whose `not` rejects
// `type: "boolean"`. hey-api drops `not`, so without this
// `{ type: "boolean", value: "on" }` parses as the value ID "on". A lane's
// `unstatedUntaggedFallbacks` adds the fallbacks whose rule the schema leaves
// out. Record the rule as an x- attribute for the union resolver, which wraps
// the variant in untaggedFallback.
//
// This is not an extensible union: that one's catch-all declares the tag key
// as a string, keeps a custom variant's payload, and gets guards. A fallback
// has none of that, so its `not` is removed here before
// annotateExtensibleUnions reads the schema. Returns the number of annotated
// variants for the call-site drift check.
function annotateUntaggedFallbacks(schemaDefs, lane, unstated) {
  let count = 0;
  const annotate = (path, variants, variant, key, rule) => {
    const siblingTags = variants
      .filter((sibling) => sibling !== variant)
      .map((sibling) => sibling.properties?.[key]?.const);
    if (
      Object.hasOwn(variant.properties ?? {}, key) ||
      siblingTags.length === 0 ||
      siblingTags.some((tag) => typeof tag !== "string") ||
      (rule.reserved &&
        JSON.stringify([...siblingTags].sort()) !==
          JSON.stringify(rule.reserved)) ||
      (rule.allowed && rule.allowed.some((tag) => siblingTags.includes(tag)))
    ) {
      throw new Error(
        `[${lane}] ${path}: unsupported untagged fallback; expected one ` +
          `anyOf variant without "${key}" beside siblings const-tagged on ` +
          `it (${JSON.stringify({ rule, siblingTags })})`,
      );
    }
    variant[UNTAGGED_FALLBACK_ATTR] = { key, rule };
    count += 1;
  };

  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      const variants = node.anyOf ?? node.oneOf;
      if (!Array.isArray(variants)) return;
      for (const variant of variants) {
        const exclusion = notClauseExclusion(variant?.not);
        if (
          !exclusion ||
          Object.hasOwn(variant.properties ?? {}, exclusion.key)
        ) {
          continue;
        }
        const clauses = variant.not.anyOf ?? [variant.not];
        if (
          variants !== node.anyOf ||
          clauses.length !== exclusion.tags.length ||
          clauses.some(
            (clause) =>
              JSON.stringify(Object.keys(clause).sort()) !==
                JSON.stringify(["properties", "required"]) ||
              JSON.stringify(clause.required) !==
                JSON.stringify([exclusion.key]) ||
              Object.keys(clause.properties).length !== 1,
          )
        ) {
          throw new Error(
            `[${lane}] ${path}: unsupported \`not\` on an untagged fallback; ` +
              `expected it to name const "${exclusion.key}" tags only ` +
              `(${JSON.stringify(variant.not)})`,
          );
        }
        annotate(path, variants, variant, exclusion.key, {
          reserved: exclusion.tags,
        });
        delete variant.not;
      }
    });
  }

  for (const [name, { key, rule }] of Object.entries(unstated)) {
    const variants = schemaDefs[name]?.anyOf;
    const untagged = (variants ?? []).filter(
      (variant) => !Object.hasOwn(variant.properties ?? {}, key),
    );
    if (untagged.length !== 1 || untagged[0].not) {
      throw new Error(
        `[${lane}] #/$defs/${name}: expected exactly one anyOf variant ` +
          `without "${key}" and without a \`not\` clause. If the schema now ` +
          `states the rule, remove ${name} from the lane's ` +
          `unstatedUntaggedFallbacks in scripts/generate.js.`,
      );
    }
    annotate(`#/$defs/${name}`, variants, untagged[0], key, rule);
  }
  return count;
}

// JSON Schema `if`/`then` makes a rule depend on the value. The schemas use
// it on `mcp/message` requests: `if` a string `toolCallId` is present,
// `then` a string `sessionId` is required. hey-api drops both keywords, so
// without this a request naming a tool call but no session parses. Record the
// pair as an x- attribute for the object resolver, which wraps the object in
// requireCompanionKey. Any other `if`/`then` shape fails generation unless
// UNRECONSTRUCTED_CONDITIONALS lists it. Returns the number of annotated
// objects for the call-site drift check.
function annotateCompanionKeys(schemaDefs, lane) {
  const stringKey = (clause) => {
    const keys = Object.keys(clause?.properties ?? {});
    return keys.length === 1 &&
      JSON.stringify(clause) ===
        JSON.stringify({
          properties: { [keys[0]]: { type: "string" } },
          required: [keys[0]],
        })
      ? keys[0]
      : undefined;
  };
  let count = 0;
  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      if (!["if", "then", "else"].some((key) => Object.hasOwn(node, key)))
        return;
      if (
        node === def &&
        UNRECONSTRUCTED_CONDITIONALS.get(name) === JSON.stringify(node.if)
      ) {
        return;
      }
      // Key order does not matter in a schema, so compare canonical forms.
      const canonical = (clause) =>
        clause && {
          properties: clause.properties,
          required: clause.required,
          ...Object.fromEntries(
            Object.entries(clause).filter(
              ([key]) => key !== "properties" && key !== "required",
            ),
          ),
        };
      const key = stringKey(canonical(node.if));
      const companion = stringKey(canonical(node.then));
      const declared = Object.keys(node.properties ?? {});
      if (
        !key ||
        !companion ||
        key === companion ||
        Object.hasOwn(node, "else") ||
        node.type !== "object" ||
        !declared.includes(key) ||
        !declared.includes(companion)
      ) {
        throw new Error(
          `[${lane}] ${path}: unsupported if/then shape; expected \`if\` ` +
            `one string property is present, \`then\` another string ` +
            `property is required, both declared by the object ` +
            `(${JSON.stringify({ if: node.if, then: node.then, else: node.else })})`,
        );
      }
      node[COMPANION_KEY_ATTR] = { key, companion };
      delete node.if;
      delete node.then;
      count += 1;
    });
  }
  return count;
}

// Like walkSchema, but skips the keys of `properties` maps, where a property
// may be *named* `oneOf` (e.g. StringPropertySchema's titled options).
function walkCombinators(node, path, visit) {
  if (Array.isArray(node)) {
    node.forEach((item, index) =>
      walkCombinators(item, `${path}/${index}`, visit),
    );
    return;
  }
  if (!node || typeof node !== "object") return;
  visit(node, path);
  for (const [key, child] of Object.entries(node)) {
    if (key === "properties" && child && typeof child === "object") {
      for (const [prop, propSchema] of Object.entries(child)) {
        walkCombinators(propSchema, `${path}/properties/${prop}`, visit);
      }
    } else {
      walkCombinators(child, `${path}/${key}`, visit);
    }
  }
}

function isDiscriminatedOneOf(variants) {
  const distinct = (values) =>
    values.every((value) => value !== undefined) &&
    new Set(values).size === values.length;
  if (distinct(variants.map((variant) => variant.const))) return true;

  const keys = Object.keys(variants[0]?.properties ?? {});
  return keys.some(
    (key) =>
      variants.every((variant) => (variant.required ?? []).includes(key)) &&
      distinct(
        variants.map((variant) => {
          const tag = variant.properties?.[key]?.const;
          return typeof tag === "string" ? tag : undefined;
        }),
      ),
  );
}

// A variant's required keys, including those of the defs it composes via
// allOf $refs.
function requiredKeysOf(variant, schemaDefs) {
  const keys = [...(variant.required ?? [])];
  for (const ref of allOfRefs(variant)) {
    keys.push(...(schemaDefs[ref]?.required ?? []));
  }
  return [...new Set(keys)];
}

// Counts the properties marked `x-deserialize-default-on-null` (serde_with's
// DefaultOnNull) after checking each has a shape the object resolver can
// derive an empty value for; the count feeds the call-site drift check.
function countDefaultOnNullProperties(schemaDefs, lane) {
  let count = 0;
  for (const [name, def] of Object.entries(schemaDefs)) {
    walkCombinators(def, `#/$defs/${name}`, (node, path) => {
      for (const [prop, property] of Object.entries(node.properties ?? {})) {
        if (!property?.["x-deserialize-default-on-null"]) continue;
        if (emptyValueFor(property) === undefined) {
          throw new Error(
            `[${lane}] ${path}/properties/${prop}: x-deserialize-default-on-null ` +
              `needs a non-nullable array or object schema to derive its empty value`,
          );
        }
        count += 1;
      }
    });
  }
  return count;
}

// The empty value DefaultOnNull substitutes for `null`, derived from the
// property's declared type: Vec -> [], map -> {}.
function emptyValueFor(property) {
  if (property.type === "array") return [];
  if (property.type === "object") return {};
  return undefined;
}

// The catch-all variant of an extensible union carries a normative `not`
// clause excluding the known variants' discriminant tags, and declares itself
// open to arbitrary extra properties — the custom variant's vendor payload —
// via `additionalProperties: true` or, for variants that flatten another enum
// (where schemars must use the draft 2020-12 keyword that sees through
// subschemas), `unevaluatedProperties: true`. hey-api drops `not` from its IR
// and understands neither openness keyword on objects with `properties`, so
// both halves of the catch-all's contract are lost. Record the `not`
// exclusion as an x- attribute for the union resolver, and translate declared
// openness into `additionalProperties: true` so the generated *types* carry
// the index signature (runtime preservation happens in preserveCustomPayload,
// applied per named def via the returned map).
function annotateExtensibleUnions(schemaDefs) {
  const defExclusions = new Map();
  for (const [name, def] of Object.entries(schemaDefs)) {
    const exclusion = annotateUnionNode(def);
    if (exclusion) {
      const tag = def.properties?.[exclusion.key];
      if (tag?.["x-deserialize-default-on-error"]) {
        // The nullable shared tag selects a branch with no reported reason.
        // Its field-level catch alone cannot salvage the sibling variant union.
        if (
          JSON.stringify(tag.type) !== JSON.stringify(["string", "null"]) ||
          (def.required ?? []).includes(exclusion.key) ||
          Object.hasOwn(tag, "default")
        ) {
          throw new Error(
            `${name}: unsupported default-on-error discriminator shape`,
          );
        }
        exclusion.defaultOnErrorTag = true;
      }
      defExclusions.set(name, exclusion);
    }
    for (const child of Object.values(def)) {
      walkSchema(child, annotateUnionNode);
    }
  }
  return defExclusions;
}

function annotateUnionNode(node) {
  const variants = node.anyOf ?? node.oneOf;
  if (!Array.isArray(variants)) return undefined;

  let exclusion;
  for (const variant of variants) {
    const found = notClauseExclusion(variant.not);
    if (!found) continue;
    variant[EXCLUDE_KNOWN_TAGS_ATTR] = found;
    if (
      variant.properties &&
      (variant.additionalProperties === true ||
        variant.unevaluatedProperties === true)
    ) {
      variant.additionalProperties = true;
    }
    exclusion = found;
  }
  return exclusion;
}

// Reads a catch-all variant's `not` clause: an anyOf of matchers, each pinning
// the shared discriminant to one known variant's const tag.
function notClauseExclusion(not) {
  if (!not) return undefined;
  const clauses = not.anyOf ?? [not];
  let key;
  const tags = [];
  for (const clause of clauses) {
    for (const [prop, propSchema] of Object.entries(clause.properties ?? {})) {
      if (typeof propSchema?.const !== "string") continue;
      if (key && key !== prop) return undefined;
      key = prop;
      tags.push(propSchema.const);
    }
  }
  return key ? { key, tags: tags.sort() } : undefined;
}

// Several schemas model forward compatibility with an "extensible union": an
// `anyOf` of known, discriminant-tagged variants plus a catch-all variant
// (identified by its normative `not` clause — see annotateExtensibleUnions)
// whose discriminant is an untyped `string`. TypeScript
// cannot narrow these — a positive discriminant check (`x.action === "accept"`)
// never removes the catch-all, because its `action: string` is a supertype of the
// tested literal, and its `[key: string]: unknown` index signature then drags
// every property read down to `unknown`. There is no consumer-side check that
// fixes this (TS has no negated-literal types).
//
// A discriminant-only guard would also be *unsound*: responses are not validated
// by the SDK, so a malformed known variant (e.g. `{action:"accept"}` with a bad
// `content`) can reach consumers. Guards therefore validate the variant payload,
// not just its tag.
//
// For each such union we emit a companion value bound to the union's type name
// (declaration merging), exposing one validated guard per variant:
//
//   if (CreateElicitationResponse.isAccept(response)) {
//     response.content; // fully typed, not `unknown`
//   }
//
// `isCustom` narrows to the catch-all: a tag no known variant uses (with a valid
// payload where the catch-all carries structure). A malformed known variant
// matches no guard — the same classification the wire validators apply via
// excludeKnownTags (see createDeserializationResolvers' union resolver).
function detectExtensibleUnions(schemaDefs, expectedUnions, lane, branded) {
  const unions = [];
  for (const [name, def] of Object.entries(schemaDefs)) {
    const union = analyzeExtensibleUnion(name, def, branded, schemaDefs);
    if (union) unions.push(union);
  }

  const detected = unions.map((union) => union.name).sort();
  const expected = [...expectedUnions].sort();
  if (JSON.stringify(detected) !== JSON.stringify(expected)) {
    throw new Error(
      `[${lane}] Extensible-union detection drifted from its expected set.\n` +
        `  expected: ${expected.join(", ") || "(none)"}\n` +
        `  detected: ${detected.join(", ") || "(none)"}\n` +
        `If the schema legitimately changed, update the ${lane} schema config in ` +
        `scripts/generate.js and that lane's guard exports.`,
    );
  }
  return unions;
}

// Unknown variants. A catch-all must accept any string tag, because receivers
// must tolerate future ACP variants. Typed that way, it also lets a value you
// build pass a malformed known variant (right tag, misspelled or missing
// field) as the catch-all, at any depth of a message. In a branded lane the
// types split each catch-all in two:
//
//   - custom variants, whose tag is `_${string}`, the protocol's prefix for
//     implementation-specific values. Known tags never start with `_`.
//   - `UnknownVariant`s, with any string tag, branded with a symbol that only
//     the types of received values carry. A value you build cannot have it.
//
// Received values keep the brand, so passing them on needs no conversion.
// The brand exists only in the types: zod still validates the catch-all as
// before. TypeScript cannot narrow past a member with a wide string tag in
// either form, so receivers narrow with the generated guards as before.

// Generates the types of a branded lane from a copy of its schema whose
// catch-all tags are pinned to a marker, then splits the object type that
// holds each marker into its custom and unknown forms.
async function brandedTypesSource(config, typesDefs) {
  let marked = 0;
  for (const def of Object.values(typesDefs)) {
    walkSchema(def, (node) => {
      const exclusion = node[EXCLUDE_KNOWN_TAGS_ATTR];
      if (!exclusion) return;
      node.properties = {
        ...node.properties,
        [exclusion.key]: {
          ...node.properties?.[exclusion.key],
          type: "string",
          const: CATCH_ALL_TAG_MARKER,
        },
      };
      marked += 1;
    });
  }

  const outputDir = `${config.stagingDir}-types`;
  await fs.rm(outputDir, { recursive: true, force: true });
  await createClient({
    input: {
      openapi: "3.1.0",
      info: {
        title: "Agent Client Protocol",
        version: config.openApiVersion,
      },
      components: { schemas: typesDefs },
    },
    output: { path: outputDir },
    plugins: [typescriptPlugin()],
  });
  const generated = await fs.readFile(`${outputDir}/types.gen.ts`, "utf8");
  await fs.rm(outputDir, { recursive: true, force: true });

  const { source, split } = splitCatchAllMembers(generated);
  if (split !== marked) {
    throw new Error(
      `[${config.name}] Marked ${marked} catch-all tags, but split ${split} ` +
        `catch-all members in the generated types; the branded types pass ` +
        `may have drifted`,
    );
  }
  const banner = source.indexOf("\n") + 1;
  return (
    source.slice(0, banner) + UNKNOWN_VARIANT_DECLARATION + source.slice(banner)
  );
}

// Replaces each object type literal that directly holds the marker with
// `(custom | UnknownVariant<unknown>)`. Scans the source once, skipping
// comments and string literals (the docs contain braces), to find the
// innermost object type literal around each marker.
function splitCatchAllMembers(source) {
  const markerLiterals = new Set([
    `"${CATCH_ALL_TAG_MARKER}"`,
    `'${CATCH_ALL_TAG_MARKER}'`,
  ]);
  const opens = [];
  const owners = new Set();
  const spans = [];
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2) + 1;
    } else if (char === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
    } else if (char === '"' || char === "'" || char === "`") {
      let end = i + 1;
      while (source[end] !== char) end += source[end] === "\\" ? 2 : 1;
      if (markerLiterals.has(source.slice(i, end + 1))) {
        owners.add(opens.at(-1));
      }
      i = end;
    } else if (char === "{") {
      opens.push(i);
    } else if (char === "}") {
      const start = opens.pop();
      if (owners.has(start)) spans.push([start, i + 1]);
    }
  }

  const marker = new RegExp(`["']${CATCH_ALL_TAG_MARKER}["']`, "g");
  let result = source;
  // Spans close in source order and never nest, so replace from the end.
  for (const [start, end] of spans.reverse()) {
    const member = result.slice(start, end);
    const custom = member.replace(marker, "`_${string}`");
    const unknown = member.replace(marker, "string");
    result =
      result.slice(0, start) +
      `(${custom} | UnknownVariant<${unknown}>)` +
      result.slice(end);
  }
  return { source: result, split: spans.length };
}

function emitExtensibleUnionGuards(unions, schemaDeserializeImport) {
  if (unions.length === 0)
    return "// This file is auto-generated by scripts/generate.js\nexport {};\n";

  const hoisted = [];
  const namespaces = [];

  for (const union of unions) {
    const methods = [];

    for (const variant of union.known) {
      hoisted.push(`const ${variant.schemaConst} = ${variant.zodExpr};`);
      methods.push(
        `  /** Narrow to the \`${variant.label}\` variant, validating its payload. */\n` +
          `  is${variant.pascal}(value: types.${union.name}): value is ${variant.tsType} {\n` +
          `    return ${variant.checkExpr};\n` +
          `  },`,
      );
    }

    // isCustom mirrors wire validation: the catch-all variant excludes the
    // known variants' tags, so a malformed known variant (right tag, wrong
    // payload) matches no guard rather than being classified as custom.
    const customChecks = [
      `typeof tag === "string"`,
      `!${JSON.stringify(union.knownTags)}.includes(tag)`,
    ];
    const customZodParts = [union.catchAll.zodExpr, union.commonZodExpr].filter(
      Boolean,
    );
    const customZodExpr = customZodParts.length
      ? chainAnd(customZodParts)
      : null;
    if (customZodExpr) {
      const schemaConst = `zGuard${union.name}Custom`;
      hoisted.push(`const ${schemaConst} = ${customZodExpr};`);
      customChecks.push(`${schemaConst}.safeParse(value).success`);
    }
    methods.push(
      `  /**\n` +
        `   * Checks for a custom or future variant with an unrecognized \`${union.discriminant}\`\n` +
        `   * value${customZodExpr ? " and valid required fields" : ""}.\n` +
        `   *\n` +
        `   * TypeScript can still include known variants after this check. Read\n` +
        `   * extra fields with \`(value as Record<string, unknown>).someKey\` and\n` +
        `   * check the field's type before using it.\n` +
        `   */\n` +
        `  isCustom(value: types.${union.name}): value is ${union.catchAll.tsType} {\n` +
        `    const tag = tagOf(value, ${JSON.stringify(union.discriminant)});\n` +
        `    return (\n      ${customChecks.join(" &&\n      ")}\n    );\n` +
        `  },`,
    );

    const guardDoc =
      `Type guards for \`${union.name}\`.\n\n` +
      `Each guard checks the variant's fields. A known tag with invalid\n` +
      `fields matches no guard, including \`isCustom\`.\n\n` +
      `Use these guards on values the SDK has parsed. The parser can\n` +
      `supply defaults or resolve ambiguous input. Guards check the value\n` +
      `as given, so raw input can fail a check even if parsing succeeds.` +
      (union.description?.includes("@experimental") ? `\n\n@experimental` : "");

    // Re-export the type next to the companion value so the two merge into one
    // name. acp.ts re-exports this pair explicitly; that explicit re-export
    // shadows the wildcard `export type *` of the same name, so the type must
    // originate here too (a same-module `export type *` + `export type {}` would
    // otherwise be a duplicate identifier). The alias carries the schema doc
    // because the shadowed types.gen.ts declaration's JSDoc doesn't follow it.
    namespaces.push(
      `${formatJsdoc(union.description)}export type ${union.name} = types.${union.name};\n` +
        `${formatJsdoc(guardDoc)}export const ${union.name} = {\n${methods.join("\n\n")}\n} as const;`,
    );
  }

  const helperImports = ["exactlyOneByRequiredKeys"].filter((helper) =>
    hoisted.some((line) => line.includes(`${helper}(`)),
  );
  return (
    `// This file is auto-generated by scripts/generate.js\n\n` +
    `import * as z from "zod/v4";\n\n` +
    (helperImports.length
      ? `import { ${helperImports.join(", ")} } from ${JSON.stringify(schemaDeserializeImport)};\n`
      : "") +
    `import type * as types from "./types.gen.js";\n` +
    `import * as validate from "./zod.gen.js";\n\n` +
    // Each guard checks the discriminant tag before running the variant's zod
    // schema: it short-circuits non-matching variants cheaply, and it keeps
    // known variants that carry no tag (e.g. titled multi-select items, whose
    // schema would accept a custom-tagged value's extra keys) from swallowing
    // custom variants.
    `function tagOf(value: unknown, key: string): unknown {\n` +
    `  return typeof value === "object" && value !== null\n` +
    `    ? (value as Record<string, unknown>)[key]\n` +
    `    : undefined;\n` +
    `}\n\n` +
    `${hoisted.join("\n")}\n\n` +
    `${namespaces.join("\n\n")}\n`
  );
}

function analyzeExtensibleUnion(name, def, branded, schemaDefs) {
  const variants = def.anyOf ?? def.oneOf;
  if (!Array.isArray(variants)) return undefined;

  // The catch-all is the variant annotateExtensibleUnions marked from its
  // normative `not` clause, which also names the discriminant and the tags the
  // known variants reserve. A schema change that stops the annotation from
  // applying skips the union here — and the lane's expected-union
  // assertion turns that skip into a generation failure.
  const catchAllVariant = variants.find((v) => v[EXCLUDE_KNOWN_TAGS_ATTR]);
  if (!catchAllVariant) return undefined;
  const { key: discriminant, tags: knownTags } =
    catchAllVariant[EXCLUDE_KNOWN_TAGS_ATTR];

  const commonKeys = Object.keys(def.properties ?? {});
  const commonPick = commonKeys.length
    ? ` & Pick<types.${name}, ${commonKeys.map((k) => JSON.stringify(k)).join(" | ")}>`
    : "";
  // The guards' predicate types claim the def-level common properties via
  // commonPick, so required (non-salvaged) ones must be validated too — a
  // guard returning true for a `message`-less request while narrowing to
  // `{ message: string }` would be unsound.
  const commonZodExpr = requiredCommonPropsExpr(name, def);

  const known = variants
    .filter((variant) => variant !== catchAllVariant)
    .map((variant) => {
      const refs = allOfRefs(variant);
      const constValue = variant.properties?.[discriminant]?.const;
      const nullTag = variant.properties?.[discriminant]?.type === "null";
      const optionalNullTag =
        nullTag && !(variant.required ?? []).includes(discriminant);
      const label =
        constValue !== undefined
          ? String(constValue)
          : (variant.title ?? refs[0] ?? discriminant);

      if (
        constValue === undefined &&
        variant.properties?.[discriminant] &&
        !nullTag
      ) {
        throw new Error(
          `${name}: known variant "${label}" declares "${discriminant}" ` +
            `without a const tag; analyzeExtensibleUnion cannot emit a sound guard for it`,
        );
      }
      // The `not` clause is the source of truth for which tags are reserved;
      // a const-tagged variant it doesn't cover would make wire validation
      // and the guards disagree about what counts as custom.
      if (constValue !== undefined && !knownTags.includes(constValue)) {
        throw new Error(
          `${name}: known variant tag ${JSON.stringify(constValue)} is not ` +
            `excluded by the catch-all's \`not\` clause (${knownTags.join(", ")})`,
        );
      }

      const typeParts = refs.map((ref) => `types.${ref}`);
      const zodParts = refs.map((ref) =>
        referencedPayloadExpr(ref, schemaDefs),
      );
      if (constValue !== undefined) {
        typeParts.push(`{ ${discriminant}: ${JSON.stringify(constValue)} }`);
        zodParts.push(
          `z.object({ ${discriminant}: z.literal(${JSON.stringify(constValue)}) })`,
        );
      } else if (nullTag) {
        typeParts.push(
          `{ ${discriminant}${optionalNullTag ? "?" : ""}: null }`,
        );
        zodParts.push(
          `z.object({ ${discriminant}: z.null()${optionalNullTag ? ".optional()" : ""} })`,
        );
      }
      const inlineRequired = requiredInlineProps(`${name}.${label}`, variant, [
        discriminant,
      ]);
      if (inlineRequired) {
        typeParts.push(inlineRequired.tsType);
        zodParts.push(inlineRequired.zodExpr);
      }
      if (zodParts.length === 0) {
        throw new Error(
          `${name}: known variant "${label}" has neither allOf $refs nor ` +
            `a const-tagged "${discriminant}"; nothing to validate against`,
        );
      }
      if (commonZodExpr) zodParts.push(commonZodExpr);

      const pascal = pascalCase(label);
      const schemaConst = `zGuard${name}${pascal}`;
      // Known variants without a const tag (e.g. titled multi-select items)
      // are identified by the *absence* of the discriminant — their zod schema
      // alone would also accept custom-tagged values, since z.object ignores
      // unknown keys.
      const tagLiteral =
        constValue !== undefined
          ? JSON.stringify(constValue)
          : nullTag
            ? "null"
            : "undefined";
      const tagExpr = `tagOf(value, ${JSON.stringify(discriminant)})`;
      const tagCheck = optionalNullTag
        ? `(${tagExpr} === null || ${tagExpr} === undefined)`
        : `${tagExpr} === ${tagLiteral}`;

      return {
        label,
        pascal,
        schemaConst,
        tsType: `(${typeParts.join(" & ")})${commonPick}`,
        zodExpr: chainAnd(zodParts),
        checkExpr: `${tagCheck} &&\n      ${schemaConst}.safeParse(value).success`,
      };
    });

  // Reconstruct the catch-all's TS type so `isCustom`'s predicate stays assignable
  // to the union, plus a zod expression for its payload when it carries structure
  // beyond an open bag of properties (e.g. a nested scope union).
  const catchAll = analyzeCatchAll(
    name,
    catchAllVariant,
    discriminant,
    branded,
  );
  catchAll.tsType += commonPick;

  return {
    name,
    description: def.description,
    discriminant,
    knownTags,
    known,
    catchAll,
    commonZodExpr,
  };
}

// Guards narrow the original value, not a salvaged parse result. Validate an
// optional referenced payload before its field-level default-on-error catch
// can hide invalid data (e.g. ErrorStopReason.error must really be an Error).
function referencedPayloadExpr(name, schemaDefs) {
  const def = schemaDefs[name];
  const props = [];
  for (const [key, property] of Object.entries(def?.properties ?? {})) {
    if (
      !property["x-deserialize-default-on-error"] ||
      (def.required ?? []).includes(key)
    ) {
      continue;
    }
    const variants = property.anyOf;
    if (
      variants?.length !== 2 ||
      !variants.some((variant) => variant.type === "null")
    ) {
      continue;
    }
    const ref = variants.find((variant) => variant.$ref)?.$ref;
    if (ref) {
      props.push(`${JSON.stringify(key)}: validate.z${refName(ref)}.nullish()`);
    }
  }
  return props.length
    ? `validate.z${name}.and(z.object({ ${props.join(", ")} }))`
    : `validate.z${name}`;
}

// Zod for the def-level common properties that are required and not salvaged
// by deserialization defaults (e.g. CreateElicitationRequest's `message`).
// Salvaged (x-deserialize-default-on-error) props are deliberately excluded:
// wire parsing is lenient about them too, so a guard skipping them matches
// post-parse reality — the generated guard doc covers this. Only shapes the
// current schema uses get a mapping; anything else must fail loudly rather
// than emit a guard laxer than the wire schema (e.g. z.number() where the
// wire uses z.int()).
function requiredCommonPropsExpr(name, def) {
  return requiredInlineProps(name, def)?.zodExpr ?? null;
}

// Type and Zod expressions for required inline object properties. Referenced
// payloads are handled separately by analyzeExtensibleUnion/analyzeCatchAll;
// this covers fields declared directly on a union variant or catch-all.
function requiredInlineProps(name, schema, excluded = []) {
  const required = (schema.required ?? []).filter(
    (prop) =>
      !excluded.includes(prop) &&
      !schema.properties?.[prop]?.["x-deserialize-default-on-error"],
  );
  if (required.length === 0) return null;

  const typeProps = [];
  const props = required.map((prop) => {
    const propertySchema = schema.properties?.[prop];
    const singleAllOfRef =
      propertySchema?.allOf?.length === 1
        ? propertySchema.allOf[0]?.$ref
        : undefined;
    const ref = propertySchema?.$ref ?? singleAllOfRef;
    const expressions = ref
      ? {
          type: `types.${refName(ref)}`,
          zod: `validate.z${refName(ref)}`,
        }
      : propertySchema?.type === "string"
        ? { type: "string", zod: "z.string()" }
        : propertySchema?.type === "boolean"
          ? { type: "boolean", zod: "z.boolean()" }
          : isUnconstrainedSchema(propertySchema)
            ? { type: "unknown", zod: "z.unknown()" }
            : undefined;
    if (!expressions) {
      throw new Error(
        `${name}: required property "${prop}" has an unsupported shape for guard emission`,
      );
    }
    typeProps.push(`${prop}: ${expressions.type}`);
    return `${prop}: ${expressions.zod}`;
  });
  return {
    tsType: `{ ${typeProps.join("; ")} }`,
    zodExpr: `z.object({ ${props.join(", ")} })`,
  };
}

function isUnconstrainedSchema(schema) {
  if (!schema) return false;
  return Object.keys(schema).every(
    (key) =>
      key === "description" ||
      key === "title" ||
      key === "$comment" ||
      key.startsWith("x-"),
  );
}

function analyzeCatchAll(name, variant, discriminant, branded) {
  const inlineRequired = requiredInlineProps(name, variant, [discriminant]);
  const nested = variant.anyOf ?? variant.oneOf;
  const refUnion = Array.isArray(nested) ? nested.flatMap(allOfRefs) : [];
  const directRefs = allOfRefs(variant);
  // Matches the generated index-signature variant: in a branded lane, split
  // into its custom and unknown forms (see brandedTypesSource).
  const bag = (tag) => `{ ${discriminant}: ${tag}; [key: string]: unknown }`;
  const openBag = branded
    ? `(${bag("`_${string}`")} | types.UnknownVariant<${bag("string")}>)`
    : `(${bag("string")})`;

  if (directRefs.length === 0 && refUnion.length === 0) {
    // Open bag of properties; the discriminant check in isCustom validates
    // its tag.
    return {
      tsType: inlineRequired
        ? `(${openBag} & ${inlineRequired.tsType})`
        : openBag,
      zodExpr: inlineRequired?.zodExpr ?? null,
    };
  }

  const tsRefs =
    refUnion.length > 0
      ? `(${refUnion.map((ref) => `types.${ref}`).join(" | ")})`
      : directRefs.map((ref) => `types.${ref}`).join(" & ");
  const refZod = refUnion.map((ref) => `validate.z${ref}`).join(", ");
  // An annotated (non-discriminated) oneOf keeps its exclusivity here too, so
  // isCustom classifies exactly what wire validation accepts.
  const oneOfKeys = Array.isArray(nested)
    ? nested.map((member) => member[ONE_OF_KEYS_ATTR])
    : [];
  const exclusive = oneOfKeys.length > 0 && oneOfKeys.every(Boolean);
  if (exclusive && refUnion.length !== nested.length) {
    throw new Error(`${name}: exclusive oneOf members must each be one $ref`);
  }
  const zodParts =
    refUnion.length > 0
      ? [
          exclusive
            ? `exactlyOneByRequiredKeys([${refZod}], ${JSON.stringify(oneOfKeys)})`
            : `z.union([${refZod}])`,
        ]
      : directRefs.map((ref) => `validate.z${ref}`);
  if (inlineRequired) zodParts.push(inlineRequired.zodExpr);
  return {
    // The index signature matches the generated union member: a custom
    // variant's extra keys are its payload and survive parsing.
    tsType:
      `(${tsRefs} & ${openBag}` +
      `${inlineRequired ? ` & ${inlineRequired.tsType}` : ""})`,
    zodExpr: chainAnd(zodParts),
  };
}

function allOfRefs(schema) {
  return (schema.allOf ?? [])
    .map((entry) => entry.$ref)
    .filter(Boolean)
    .map(refName);
}

function chainAnd(zodParts) {
  return (
    zodParts[0] +
    zodParts
      .slice(1)
      .map((part) => `.and(${part})`)
      .join("")
  );
}

function refName(ref) {
  return ref.split("/").pop();
}

function pascalCase(value) {
  return String(value)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function createDeserializationResolvers(
  defExclusions,
  anyValueUnions,
  schemaDeserializeImport,
) {
  return {
    array(ctx) {
      const skipsInvalidItems = ctx.schema["x-deserialize-skip-invalid-items"];
      const base = skipsInvalidItems
        ? vecSkipErrorExpression(ctx, schemaDeserializeImport)
        : ctx.nodes.base(ctx);

      ctx.chain.current = base;
      const lengthResult = ctx.nodes.length(ctx);
      if (lengthResult) {
        ctx.chain.current = lengthResult;
      } else {
        const minLengthResult = ctx.nodes.minLength(ctx);
        if (minLengthResult) ctx.chain.current = minLengthResult;
        const maxLengthResult = ctx.nodes.maxLength(ctx);
        if (maxLengthResult) ctx.chain.current = maxLengthResult;
      }

      if (!skipsInvalidItems) {
        ctx.chain.current = limitIssuesExpression(
          ctx,
          ctx.chain.current,
          schemaDeserializeImport,
        );
      }
      return ctx.chain.current;
    },

    // hey-api coerces int64/uint64 to bigint, but ACP carries them as JSON
    // numbers. Emit a number with the same checks hey-api applies to other
    // integer formats — integer-ness and the schema's declared bounds — but
    // not the format's own bigint range, which a JS number can't express.
    // wideInt (not z.int()) keeps values beyond the safe-integer range
    // that a 64-bit peer may legitimately send.
    number(ctx) {
      if (!shouldEmitNumberForBigIntFormat(ctx.schema.format)) {
        return undefined;
      }

      const { utils } = ctx;
      ctx.utils = {
        ...utils,
        getIntegerLimit: () => undefined,
        maybeBigInt: (value) => ctx.$.fromValue(value),
        shouldCoerceToBigInt: () => false,
      };
      try {
        const constNode = ctx.nodes.const(ctx);
        if (constNode) {
          ctx.chain.current = constNode;
          return ctx.chain.current;
        }
        ctx.chain.current =
          ctx.schema.type === "integer"
            ? ctx
                .$(
                  schemaDeserializeSymbol(
                    ctx.plugin,
                    "wideInt",
                    schemaDeserializeImport,
                  ),
                )
                .call()
            : ctx.$(ctx.plugin.imports.z).attr("number").call();
        const min = ctx.nodes.min(ctx);
        if (min) ctx.chain.current = min;
        const max = ctx.nodes.max(ctx);
        if (max) ctx.chain.current = max;
        return ctx.chain.current;
      } finally {
        ctx.utils = utils;
      }
    },

    object(ctx) {
      // Restores the forbidden keys recorded by annotateForbiddenKeys around
      // whichever object expression the schema otherwise gets.
      const forbiddenKeys = ctx.schema[FORBIDDEN_KEYS_ATTR];
      const forbidKeys = (expression) =>
        ctx
          .$(
            schemaDeserializeSymbol(
              ctx.plugin,
              "forbidKeys",
              schemaDeserializeImport,
            ),
          )
          .call(expression, ctx.$.fromValue(forbiddenKeys));
      // Restores the `if`/`then` pair recorded by annotateCompanionKeys the
      // same way.
      const companionKey = ctx.schema[COMPANION_KEY_ATTR];
      const restoreKeyRules = (expression) => {
        const forbidden = forbiddenKeys ? forbidKeys(expression) : expression;
        return companionKey
          ? ctx
              .$(
                schemaDeserializeSymbol(
                  ctx.plugin,
                  "requireCompanionKey",
                  schemaDeserializeImport,
                ),
              )
              .call(
                forbidden,
                ctx.$.fromValue(companionKey.key),
                ctx.$.fromValue(companionKey.companion),
              )
          : forbidden;
      };

      const open = ctx.schema[OPEN_OBJECT_ATTR] === true;
      if (
        !hasDefaultOnErrorProperties(ctx.schema) &&
        !hasDefaultOnNullProperties(ctx.schema) &&
        !open
      ) {
        if (forbiddenKeys || companionKey) {
          return restoreKeyRules(ctx.nodes.base(ctx));
        }
        // hey-api emits an object schema with typed `additionalProperties` as a
        // record.
        const values = ctx.schema.additionalProperties;
        return values && values.type !== "unknown"
          ? limitIssuesExpression(
              ctx,
              ctx.nodes.base(ctx),
              schemaDeserializeImport,
            )
          : undefined;
      }

      const shape = ctx.$.object().pretty();
      for (const name in ctx.schema.properties) {
        const property = ctx.schema.properties[name];
        const isRequired = ctx.schema.required?.includes(name) === true;
        const propertyResult = ctx.walk(
          property,
          childContext(
            { path: ctx.path, plugin: ctx.plugin },
            "properties",
            name,
          ),
        );
        ctx._childResults.push(propertyResult);

        const finalExpression = propertyExpression(
          ctx,
          name,
          property,
          propertyResult,
          isRequired,
          schemaDeserializeImport,
        );

        shape.prop(
          name,
          property["x-deserialize-default-on-error"]
            ? defaultOnErrorExpression(
                ctx,
                finalExpression,
                property,
                isRequired,
                schemaDeserializeImport,
              )
            : finalExpression,
        );
      }

      if (open) {
        if (forbiddenKeys || companionKey) {
          throw new Error(
            `Unable to restore key rules on the open object ${jsonPointerPath(ctx.path)}`,
          );
        }
        return ctx.$(ctx.plugin.imports.z).attr("looseObject").call(shape);
      }

      const defaultShape = ctx.nodes.shape;
      ctx.nodes.shape = () => shape;
      const base = ctx.nodes.base(ctx);
      ctx.nodes.shape = defaultShape;
      return restoreKeyRules(base);
    },

    // Restores the catch-all exclusion recorded by annotateExtensibleUnions:
    // without it the emitted union is laxer than the schema, and a malformed
    // known variant (right tag, wrong payload) would parse via the catch-all
    // as a "custom" variant. When the union IS an annotated named def (a pure
    // union like MultiSelectItems), also wrap it in preserveCustomPayload so
    // a custom variant's vendor payload survives the stripping parse.
    union(ctx) {
      // A def recorded by annotateAnyValueUnions accepts every value, so it
      // parses as the value received.
      if (anyValueUnions.has(namedDef(ctx))) {
        ctx.chain.current = ctx.$(ctx.plugin.imports.z).attr("unknown").call();
        return ctx.chain.current;
      }

      const oneOfKeys = ctx.schemas.map((member) => member[ONE_OF_KEYS_ATTR]);
      if (oneOfKeys.some(Boolean)) {
        if (!oneOfKeys.every(Boolean) || ctx.schemas.some(memberExclusion)) {
          throw new Error(
            `Unable to apply oneOf exclusivity to ${jsonPointerPath(ctx.path)}`,
          );
        }
        ctx.chain.current = ctx
          .$(
            schemaDeserializeSymbol(
              ctx.plugin,
              "exactlyOneByRequiredKeys",
              schemaDeserializeImport,
            ),
          )
          .call(
            ctx.$.array(...ctx.childResults.map((child) => child.chain)),
            ctx.$.fromValue(oneOfKeys),
          );
        return ctx.chain.current;
      }

      let excluded = false;
      // Restores the rule recorded by annotateUntaggedFallbacks.
      ctx.schemas.forEach((member, index) => {
        const fallback = memberAttribute(member, UNTAGGED_FALLBACK_ATTR);
        if (!fallback) return;
        const child = ctx.childResults[index];
        child.chain = ctx
          .$(
            schemaDeserializeSymbol(
              ctx.plugin,
              "untaggedFallback",
              schemaDeserializeImport,
            ),
          )
          .call(
            child.chain,
            ctx.$.fromValue(fallback.key),
            ctx.$.fromValue(fallback.rule),
          );
        excluded = true;
      });
      ctx.schemas.forEach((member, index) => {
        const exclusion = memberExclusion(member);
        if (!exclusion) return;
        const child = ctx.childResults[index];
        child.chain = deserializeWrap(
          ctx,
          "excludeKnownTags",
          child.chain,
          exclusion,
          schemaDeserializeImport,
        );
        excluded = true;
      });

      const defLevel = annotatedDefExclusion(ctx, defExclusions);
      if (!excluded && !defLevel) return undefined;

      ctx.chain.current = ctx.nodes.base(ctx);
      if (defLevel) {
        ctx.chain.current = extensibleUnionExpression(
          ctx,
          ctx.chain.current,
          defLevel,
          schemaDeserializeImport,
        );
      }
      return ctx.chain.current;
    },

    // Annotated defs that hey-api emits as intersections (a variant union
    // combined with shared properties, e.g. CreateElicitationRequest) get
    // their payload preservation here, at the def's outermost expression.
    // Preservation must wrap the WHOLE def: re-attaching raw keys inside a
    // union member would make zod's intersection merge throw on keys that a
    // sibling schema parses to a different value (e.g. a salvaged `_meta`).
    intersection(ctx) {
      const defLevel = annotatedDefExclusion(ctx, defExclusions);
      if (!defLevel) return undefined;

      ctx.chain.current = extensibleUnionExpression(
        ctx,
        ctx.nodes.base(ctx),
        defLevel,
        schemaDeserializeImport,
      );
      return ctx.chain.current;
    },
  };
}

// The exclusion annotation on a union member in hey-api's IR. When the
// catch-all composes a payload with its tag (allOf), the IR splits it into an
// `and` composite and copies peripheral attributes onto the items.
function memberExclusion(member) {
  return memberAttribute(member, EXCLUDE_KNOWN_TAGS_ATTR);
}

function memberAttribute(member, attribute) {
  if (member[attribute]) return member[attribute];
  if (member.logicalOperator === "and" && Array.isArray(member.items)) {
    return member.items.find((item) => item[attribute])?.[attribute];
  }
  return undefined;
}

// The exclusion for the extensible union a resolver is emitting, but only
// when it is the named def itself (path `components/schemas/<Name>`) — nested
// occurrences of the same shapes reference the def by $ref and must not be
// double-wrapped.
function annotatedDefExclusion(ctx, defExclusions) {
  const name = namedDef(ctx);
  return name === undefined ? undefined : defExclusions.get(name);
}

// The name of the def a resolver is emitting when it is the named def itself
// (path `components/schemas/<Name>`), and undefined for any schema nested in
// a def.
function namedDef(ctx) {
  const segments = fromRef(ctx.path) ?? ctx.path;
  if (!Array.isArray(segments) || segments.length !== 3) return undefined;
  if (segments[0] !== "components" || segments[1] !== "schemas") {
    return undefined;
  }
  return segments[2];
}

function extensibleUnionExpression(
  ctx,
  expression,
  exclusion,
  schemaDeserializeImport,
) {
  const preserved = deserializeWrap(
    ctx,
    "preserveCustomPayload",
    expression,
    exclusion,
    schemaDeserializeImport,
  );
  if (!exclusion.defaultOnErrorTag) return preserved;
  return ctx
    .$(
      schemaDeserializeSymbol(
        ctx.plugin,
        "defaultOnErrorOptionalStringTag",
        schemaDeserializeImport,
      ),
    )
    .call(preserved, ctx.$.fromValue(exclusion.key));
}

// Both schema-deserialize helpers share the (schema, key, knownTags) contract.
function deserializeWrap(
  ctx,
  helperName,
  expression,
  exclusion,
  schemaDeserializeImport,
) {
  return ctx
    .$(schemaDeserializeSymbol(ctx.plugin, helperName, schemaDeserializeImport))
    .call(
      expression,
      ctx.$.fromValue(exclusion.key),
      ctx.$.fromValue(exclusion.tags),
    );
}

function shouldEmitNumberForBigIntFormat(format) {
  return format === "int64" || format === "uint64";
}

function childContext(ctx, ...segments) {
  return {
    path: ref([...fromRef(ctx.path), ...segments]),
    plugin: ctx.plugin,
  };
}

function ref(path) {
  return { "~ref": path };
}

function fromRef(ref) {
  return ref?.["~ref"];
}

function jsonPointerPath(ref) {
  return `#/${fromRef(ref).map(jsonPointerSegment).join("/")}`;
}

function jsonPointerSegment(segment) {
  return String(segment).replaceAll("~", "~0").replaceAll("/", "~1");
}

function hasDefaultOnErrorProperties(schema) {
  return Object.values(schema.properties ?? {}).some(
    (property) => property["x-deserialize-default-on-error"],
  );
}

function hasDefaultOnNullProperties(schema) {
  return Object.values(schema.properties ?? {}).some(
    (property) => property["x-deserialize-default-on-null"],
  );
}

function propertyExpression(
  ctx,
  name,
  property,
  propertyResult,
  isRequired,
  schemaDeserializeImport,
) {
  if (property["x-deserialize-default-on-null"]) {
    return defaultOnNullExpression(
      ctx,
      name,
      property,
      propertyResult,
      isRequired,
      schemaDeserializeImport,
    );
  }
  if (!property["x-deserialize-skip-invalid-items"]) {
    return ctx.applyModifiers(propertyResult, { optional: !isRequired }).chain;
  }

  const itemSchema = getArrayItemSchema(property);
  if (!itemSchema) {
    throw new Error(
      `Unable to apply x-deserialize-skip-invalid-items to ${jsonPointerPath(childContext(ctx, "properties", name).path)}`,
    );
  }

  const itemResult = ctx.walk(
    itemSchema,
    childContext(
      { path: ctx.path, plugin: ctx.plugin },
      "properties",
      name,
      "items",
      0,
    ),
  );

  return ctx.applyModifiers(
    {
      chain: ctx
        .$(
          schemaDeserializeSymbol(
            ctx.plugin,
            "vecSkipError",
            schemaDeserializeImport,
          ),
        )
        .call(ctx.applyModifiers(itemResult, { optional: false }).chain),
      meta: propertyResult.meta,
    },
    { optional: !isRequired },
  ).chain;
}

// serde_with's DefaultOnNull: `null` becomes the empty value, applied inside
// `.optional()` so an omitted optional key stays `undefined` and an omitted
// required key still fails. The generated types keep the non-null shape (the
// parsed output); only parsing accepts `null`.
function defaultOnNullExpression(
  ctx,
  name,
  property,
  propertyResult,
  isRequired,
  schemaDeserializeImport,
) {
  const empty = emptyValueFor(property);
  const { meta } = propertyResult;
  if (
    empty === undefined ||
    meta.nullable ||
    meta.default !== undefined ||
    property["x-deserialize-skip-invalid-items"]
  ) {
    throw new Error(
      `Unable to apply x-deserialize-default-on-null to ${jsonPointerPath(childContext(ctx, "properties", name).path)}`,
    );
  }

  const inner = ctx.applyModifiers(propertyResult, { optional: false }).chain;
  const wrapped = ctx
    .$(
      schemaDeserializeSymbol(
        ctx.plugin,
        "defaultOnNull",
        schemaDeserializeImport,
      ),
    )
    .call(inner, ctx.$.func().do(ctx.$.return(ctx.$.fromValue(empty))));
  return ctx.applyModifiers(
    { chain: wrapped, meta: { ...meta, readonly: false } },
    { optional: !isRequired },
  ).chain;
}

function getArrayItemSchema(schema) {
  if (schema.type === "array" && schema.items) {
    return Array.isArray(schema.items) ? schema.items[0] : schema.items;
  }

  const items = Array.isArray(schema.items) ? schema.items : [];
  for (const item of items) {
    const itemSchema = getArrayItemSchema(item);
    if (itemSchema) return itemSchema;
  }

  return undefined;
}

function vecSkipErrorExpression(ctx, schemaDeserializeImport) {
  const vecSkipError = schemaDeserializeSymbol(
    ctx.plugin,
    "vecSkipError",
    schemaDeserializeImport,
  );

  if (ctx.childResults.length !== 1) {
    throw new Error(
      `Unable to apply x-deserialize-skip-invalid-items to ${jsonPointerPath(ctx.path)}`,
    );
  }

  return ctx
    .$(vecSkipError)
    .call(ctx.applyModifiers(ctx.childResults[0], { optional: false }).chain);
}

function limitIssuesExpression(ctx, expression, schemaDeserializeImport) {
  return ctx
    .$(
      schemaDeserializeSymbol(
        ctx.plugin,
        "limitIssues",
        schemaDeserializeImport,
      ),
    )
    .call(expression);
}

function defaultOnErrorExpression(
  ctx,
  schemaExpression,
  schema,
  isRequired,
  schemaDeserializeImport,
) {
  const helper = schemaDeserializeSymbol(
    ctx.plugin,
    isRequired ? "requiredDefaultOnError" : "defaultOnError",
    schemaDeserializeImport,
  );

  return ctx
    .$(helper)
    .call(
      schemaExpression,
      fallbackFunctionExpression(ctx, schema, isRequired),
    );
}

function schemaDeserializeSymbol(plugin, name, external) {
  return plugin.symbolOnce(name, {
    external,
  });
}

function fallbackFunctionExpression(ctx, schema, isRequired) {
  return ctx.$.func().do(
    ctx.$.return(fallbackValueExpression(ctx, schema, isRequired)),
  );
}

function fallbackValueExpression(ctx, schema, isRequired) {
  if (Object.hasOwn(schema, "default")) {
    const value = ctx.$.fromValue(schema.default);
    return isPrimitiveLiteral(schema.default)
      ? ctx.$(value).as("const")
      : value;
  }

  if (isArraySchema(schema) && (isRequired || !isNullableSchema(schema))) {
    return ctx.$.array();
  }

  return ctx.$.id("undefined");
}

function isPrimitiveLiteral(value) {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isArraySchema(schema) {
  return schema.type === "array";
}

function isNullableSchema(schema) {
  return schema.nullable === true;
}

function injectDocIfMissing(src, exportStr, description) {
  const idx = src.indexOf(exportStr);
  if (idx === -1) return src;

  const before = src.substring(0, idx);
  if (/\*\/\s*$/.test(before)) return src;

  return src.slice(0, idx) + formatJsdoc(description) + src.slice(idx);
}

function formatJsdoc(description) {
  if (!description) return "";
  const lines = description.split("\n");
  return (
    "/**\n" + lines.map((l) => (l ? ` * ${l}` : " *")).join("\n") + "\n */\n"
  );
}

// Appends a note to the doc block directly preceding `exportStr`, creating
// the block when none exists.
function appendDocNote(src, exportStr, note) {
  const idx = src.indexOf(exportStr);
  if (idx === -1) return src;

  const before = src.slice(0, idx);
  if (!/\*\/\s*$/.test(before)) return injectDocIfMissing(src, exportStr, note);

  const closing = before.lastIndexOf("*/");
  const lines = note.split("\n").map((l) => (l ? ` * ${l}` : " *"));
  return `${src.slice(0, closing)}*\n${lines.join("\n")}\n ${src.slice(closing)}`;
}
