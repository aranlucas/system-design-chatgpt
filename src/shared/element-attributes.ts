import { z } from "zod/mini";
import type { El } from "./protocol.ts";

const point = z.tuple([z.number(), z.number()]);

const metadataContract = z.looseObject({
  author: z.optional(z.string()),
  editedBy: z.optional(z.string()),
  icon: z.optional(z.string()),
  iconFill: z.optional(z.string()),
  kind: z.optional(z.string()),
  componentPart: z.optional(z.boolean()),
  componentLabel: z.optional(z.boolean()),
});

type ElementMetadata = z.infer<typeof metadataContract>;

// Validate only the named fields and return the original metadata object. Unknown
// extension keys, identity, and own keys such as __proto__ remain untouched.
const metadata = z.custom<ElementMetadata>((value) => metadataContract.safeParse(value).success);

const bindingContract = z.looseObject({
  elementId: z.string(),
  focus: z.optional(z.number()),
  gap: z.optional(z.number()),
  fixedPoint: z.optional(z.nullable(point)),
  mode: z.optional(z.string()),
});

type ElementBinding = z.infer<typeof bindingContract>;

const binding = z.custom<ElementBinding>((value) => bindingContract.safeParse(value).success);

const boundContract = z.looseObject({ id: z.string(), type: z.string() });

type BoundElement = z.infer<typeof boundContract>;

const bound = z.custom<BoundElement>((value) => boundContract.safeParse(value).success);

const attributesContract = z.object({
  roundness: z.optional(
    z.nullable(z.looseObject({ type: z.number(), value: z.optional(z.number()) })),
  ),
  name: z.optional(z.nullable(z.string())),
  text: z.optional(z.string()),
  originalText: z.optional(z.string()),
  strokeColor: z.optional(z.string()),
  backgroundColor: z.optional(z.string()),
  fillStyle: z.optional(z.string()),
  strokeStyle: z.optional(z.string()),
  strokeWidth: z.optional(z.number()),
  fontSize: z.optional(z.number()),
  fontFamily: z.optional(z.number()),
  textAlign: z.optional(z.string()),
  verticalAlign: z.optional(z.string()),
  lineHeight: z.optional(z.number()),
  roughness: z.optional(z.number()),
  opacity: z.optional(z.number()),
  seed: z.optional(z.number()),
  angle: z.optional(z.number()),
  baseHeight: z.optional(z.number()),
  labelPosition: z.optional(z.nullable(z.number())),
  frameId: z.optional(z.nullable(z.string())),
  containerId: z.optional(z.nullable(z.string())),
  groupIds: z.optional(z.array(z.string())),
  points: z.optional(z.array(point)),
  boundElements: z.optional(z.nullable(z.array(bound))),
  startBinding: z.optional(z.nullable(binding)),
  endBinding: z.optional(z.nullable(binding)),
  startArrowhead: z.optional(z.nullable(z.string())),
  endArrowhead: z.optional(z.nullable(z.string())),
  elbowed: z.optional(z.boolean()),
  customData: z.optional(z.nullable(metadata)),
});

export type ElementAttributes = z.infer<typeof attributesContract>;

type AttributeContracts = {
  [Key in keyof ElementAttributes]-?: z.ZodMiniType<ElementAttributes[Key]>;
};

const attributes: AttributeContracts = attributesContract.shape;

/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- These checks are the first half of the parse in elementAttribute: they see raw values, and any they do not recognise go to the Zod contract. */
type Check = (value: unknown) => boolean;

type FieldCheck = [name: string, check: Check];

type Fields = Record<string, unknown>;

const absent: Check = (value) => value === undefined;

const nullish: Check = (value) => value === undefined || value === null;

const isString: Check = (value) => typeof value === "string";

const isNumber: Check = (value) => Number.isFinite(value);

const isBoolean: Check = (value) => typeof value === "boolean";

const isPoint: Check = (value) =>
  Array.isArray(value) && value.length === 2 && isNumber(value[0]) && isNumber(value[1]);

const listOf =
  (item: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(item);

const record =
  (fields: FieldCheck[]): Check =>
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    // SAFETY: a non-null, non-array object; each property read is itself checked as unknown.
    fields.every(([name, check]) => check((value as Fields)[name]));

const optional =
  (check: Check): Check =>
  (value) =>
    absent(value) || check(value);

const nullable =
  (check: Check): Check =>
  (value) =>
    nullish(value) || check(value);

const bindingCheck = nullable(
  record([
    ["elementId", isString],
    ["focus", optional(isNumber)],
    ["gap", optional(isNumber)],
    ["fixedPoint", nullable(isPoint)],
    ["mode", optional(isString)],
  ]),
);

// Scene reads attributes inside scans of the whole board, where a schema parse per read took most
// of the time of an edit. These checks recognise ordinary valid values. Each must accept only what
// its contract accepts; anything else goes to the contract, which decides and reports the error.
const checks: Record<keyof AttributeContracts, Check> = {
  roundness: nullish,
  name: nullable(isString),
  text: optional(isString),
  originalText: optional(isString),
  strokeColor: optional(isString),
  backgroundColor: optional(isString),
  fillStyle: optional(isString),
  strokeStyle: optional(isString),
  strokeWidth: optional(isNumber),
  fontSize: optional(isNumber),
  fontFamily: optional(isNumber),
  textAlign: optional(isString),
  verticalAlign: optional(isString),
  lineHeight: optional(isNumber),
  roughness: optional(isNumber),
  opacity: optional(isNumber),
  seed: optional(isNumber),
  angle: optional(isNumber),
  baseHeight: optional(isNumber),
  labelPosition: nullable(isNumber),
  frameId: nullable(isString),
  containerId: nullable(isString),
  groupIds: optional(listOf(isString)),
  points: optional(listOf(isPoint)),
  boundElements: nullable(
    listOf(
      record([
        ["id", isString],
        ["type", isString],
      ]),
    ),
  ),
  startBinding: bindingCheck,
  endBinding: bindingCheck,
  startArrowhead: nullable(isString),
  endArrowhead: nullable(isString),
  elbowed: optional(isBoolean),
  customData: nullable(
    record([
      ["author", optional(isString)],
      ["editedBy", optional(isString)],
      ["icon", optional(isString)],
      ["iconFill", optional(isString)],
      ["kind", optional(isString)],
      ["componentPart", optional(isBoolean)],
      ["componentLabel", optional(isBoolean)],
    ]),
  ),
};

/* eslint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */

export type ElementAttributeValue<Key extends keyof AttributeContracts> = z.core.output<
  AttributeContracts[Key]
>;

/**
 * Read one used library field without narrowing the opaque stored wire payload.
 * Lists may be the stored ones, not copies: replace them, never change them in place.
 */
export function elementAttribute<Key extends keyof ElementAttributes>(
  element: El | null | undefined,
  key: Key,
): ElementAttributeValue<Key> {
  const value = element?.[key];

  if (checks[key](value)) {
    // SAFETY: checks[key] accepts only values that attributes[key] accepts.
    return value as ElementAttributeValue<Key>;
  }

  // SAFETY: AttributeContracts pairs each key with its exact output schema; parsing
  // validates that field before TypeScript recovers the key-correlated return type.
  return attributes[key].parse(value) as ElementAttributeValue<Key>;
}

/** Require a field only in operations whose existing preconditions need it. */
export function requiredElementAttribute<Key extends keyof ElementAttributes>(
  element: El | null | undefined,
  key: Key,
): NonNullable<ElementAttributeValue<Key>> {
  const value = elementAttribute(element, key);

  if (value === null || value === undefined) {
    throw new Error(`Missing ${key} on element ${element?.id ?? "unknown"}`);
  }

  return value;
}
