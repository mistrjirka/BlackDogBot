import { z } from "zod";

/**
 * Converts a JSON Schema object to a Zod schema at runtime.
 * Supports a subset of JSON Schema features commonly used in agent node outputs.
 *
 * Supported types:
 * - string, number, integer, boolean, null
 * - string enums and anyOf alternatives
 * - array (with items)
 * - object (with properties)
 * - required fields
 * - optional fields (not in required array)
 * - nested objects and arrays
 *
 * Not supported:
 * - $ref, $schema, definitions
 * - Pattern matching, min/max length
 * - oneOf, allOf
 */

type JsonSchema = Record<string, unknown>;

function normalizeStrictObjectSchema(schema: JsonSchema): JsonSchema {
  const normalized: JsonSchema = { ...schema };
  const schemaType: unknown = normalized.type;

  if (schemaType === "object") {
    const properties: unknown = normalized.properties;

    if (properties && typeof properties === "object") {
      const propertyEntries: [string, JsonSchema][] = Object.entries(properties as Record<string, JsonSchema>);
      const normalizedProperties: Record<string, JsonSchema> = {};

      for (const [key, propertySchema] of propertyEntries) {
        if (propertySchema && typeof propertySchema === "object") {
          normalizedProperties[key] = normalizeStrictObjectSchema(propertySchema);
        } else {
          normalizedProperties[key] = propertySchema;
        }
      }

      normalized.properties = normalizedProperties;
      // Only force all properties required if the original schema did not
      // explicitly specify a required array.
      if (!Array.isArray(normalized.required)) {
        normalized.required = Object.keys(normalizedProperties);
      }
    }
  }

  if (schemaType === "array") {
    const items: unknown = normalized.items;

    if (items && typeof items === "object") {
      normalized.items = normalizeStrictObjectSchema(items as JsonSchema);
    }
  }

  return normalized;
}

/**
 * Converts a JSON Schema to a Zod schema.
 * Returns z.unknown() for unsupported or invalid schemas.
 */
export function jsonSchemaToZod(schema: JsonSchema | undefined | null): z.ZodType {
  if (!schema || typeof schema !== "object") return z.unknown();
  const result = convertSchema(schema);
  return typeof schema.description === "string" && schema.description.trim()
    ? result.describe(schema.description) : result;
}

function convertSchema(schema: JsonSchema): z.ZodType {

  // MCP servers often wrap an enum and null in anyOf. Keep both choices
  // visible to the model and validate the same choices before execution.
  if (Array.isArray(schema.anyOf)) {
    const alternatives = schema.anyOf.map(jsonSchemaToZod);
    const [first, second, ...rest] = alternatives;
    if (!first) return z.never();
    const union = second ? z.union([first, second, ...rest]) : first;
    const { anyOf: _alternatives, ...siblings } = schema;
    if (siblings.type || siblings.enum || siblings.properties) {
      return jsonSchemaToZod(siblings).and(union);
    }
    return union;
  }

  // Preserve literal string enum constraints from MCP tool schemas. Without
  // this, the model sees an unconstrained string (e.g. Playwright scale) and
  // can generate values rejected by the MCP server.
  if (Array.isArray(schema.enum) && schema.enum.length > 0 &&
      schema.enum.every((value: unknown): value is string => typeof value === "string")) {
    return z.enum(schema.enum as [string, ...string[]]);
  }

  const type: unknown = schema.type;

  // Handle union types (type: ["string", "null"])
  if (Array.isArray(type)) {
    return handleUnionType(schema, type);
  }

  switch (type) {
    case "string":
      return z.string();

    case "number":
    case "integer": {
      let number = type === "integer" ? z.number().int() : z.number();
      if (typeof schema.minimum === "number") number = number.min(schema.minimum);
      if (typeof schema.maximum === "number") number = number.max(schema.maximum);
      if (typeof schema.exclusiveMinimum === "number") number = number.gt(schema.exclusiveMinimum);
      if (typeof schema.exclusiveMaximum === "number") number = number.lt(schema.exclusiveMaximum);
      return number;
    }

    case "boolean":
      return z.boolean();

    case "null":
      return z.null();

    case "array":
      return handleArraySchema(schema);

    case "object":
      return handleObjectSchema(schema);

    default:
      // If no type is specified, try to infer from properties
      if (schema.properties && typeof schema.properties === "object") {
        return handleObjectSchema(schema);
      }

      return z.unknown();
  }
}

/**
 * Handles union types like ["string", "null"] which means optional/nullable.
 */
function handleUnionType(schema: JsonSchema, types: string[]): z.ZodType {
  // Filter out null to get the base types
  const nonNullTypes: string[] = types.filter((t) => t !== "null");
  const isNullable: boolean = types.includes("null");

  if (nonNullTypes.length === 0) {
    return z.null();
  }

  if (nonNullTypes.length === 1) {
    // Single non-null type — straightforward conversion
    const baseSchema: z.ZodType = jsonSchemaToZod({ ...schema, type: nonNullTypes[0] });
    return isNullable ? baseSchema.nullable() : baseSchema;
  }

  // Multiple non-null types — create a union of distinct schemas
  const zodSchemas: z.ZodType[] = nonNullTypes.map((t) =>
    jsonSchemaToZod({ ...schema, type: t }),
  );
  const unionSchema: z.ZodType = z.union([zodSchemas[0], zodSchemas[1], ...zodSchemas.slice(2)]);
  return isNullable ? unionSchema.nullable() : unionSchema;
}

/**
 * Handles array schemas with items definition.
 */
function handleArraySchema(schema: JsonSchema): z.ZodType {
  const items: unknown = schema.items;

  if (!items || typeof items !== "object") {
    // Array without items definition - accept any array
    return z.array(z.unknown());
  }

  const itemSchema: z.ZodType = jsonSchemaToZod(items as JsonSchema);

  return z.array(itemSchema);
}

/**
 * Handles object schemas with properties definition.
 */
function handleObjectSchema(schema: JsonSchema): z.ZodType {
  const properties: unknown = schema.properties;
  const required: unknown = schema.required;

  if (!properties || typeof properties !== "object") {
    // Object without properties - accept any object
    return z.record(z.string(), z.unknown());
  }

  const requiredSet: Set<string> = new Set(
    Array.isArray(required) ? required.filter((r): r is string => typeof r === "string") : [],
  );

  const shape: Record<string, z.ZodType> = {};

  for (const [key, propSchema] of Object.entries(properties as Record<string, JsonSchema>)) {
    const zodSchema: z.ZodType = jsonSchemaToZod(propSchema);

    if (requiredSet.has(key)) {
      shape[key] = zodSchema;
    } else {
      shape[key] = zodSchema.optional();
    }
  }

  return z.object(shape as z.ZodRawShape);
}

/**
 * Creates a Zod schema from JSON Schema that accepts Record<string, unknown>.
 * This is the main entry point for agent node output validation.
 *
 * @param schema - The JSON Schema to convert
 * @returns A Zod schema that validates objects matching the schema
 */
export function createOutputZodSchema(schema: JsonSchema | undefined | null): z.ZodType<Record<string, unknown>> {
  if (!schema) {
    // No schema provided - accept any object
    return z.record(z.string(), z.unknown());
  }

  const normalizedSchema: JsonSchema = normalizeStrictObjectSchema(schema);
  const zodSchema: z.ZodType = jsonSchemaToZod(normalizedSchema);

  // Ensure the schema is for an object
  if (zodSchema instanceof z.ZodObject) {
    return zodSchema as z.ZodType<Record<string, unknown>>;
  }

  // If it's not an object schema, wrap it in an object with a "result" key
  // This handles edge cases where the schema might be something else
  return z.record(z.string(), z.unknown());
}
