import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { nonEmpty } from "../config/validation.js";
import { CLAIM_NAME_PATTERN, CLAIM_PREFIX, PRINCIPAL_ID } from "../config/access-config.js";
import {
  isBoundParameter,
  type BoundParameterConfig,
  type CallerParameterConfig,
  type ParameterConfig,
} from "../types/config.js";

const schemas: Record<CallerParameterConfig["type"], z.ZodType> = {
  string: z.string(),
  integer: z.number().int(),
  float: z.number(),
  boolean: z.boolean(),
  array: z.array(z.unknown()),
};
const validTypes = Object.keys(schemas);

/** One input per caller name, in first-use order. Bound positions can refer to different claims. */
export function customToolInputs(parameters: ParameterConfig[] = []) {
  const inputs = new Map<string | number, { param: ParameterConfig; required: boolean }>();
  for (const [index, param] of parameters.entries()) {
    if (isBoundParameter(param)) {
      inputs.set(index, { param, required: false });
      continue;
    }
    // Positions share a type and choices, but each needs a value or its own default.
    const required = param.required !== false && param.default === undefined;
    inputs.set(param.name, { param, required: required || inputs.get(param.name)?.required === true });
  }
  return [...inputs.values()];
}

// The same allowed_values apply to defaults and arguments, element by element for arrays.
function isAllowed(param: CallerParameterConfig, value: unknown): boolean {
  const allowed = param.allowed_values;
  if (!allowed) return true;
  return param.type === "array" && Array.isArray(value)
    ? value.every((item) => allowed.includes(item))
    : allowed.includes(value);
}

function fieldSchema(param: CallerParameterConfig): z.ZodType {
  const allowed = param.allowed_values;
  const schema = schemas[param.type];
  if (!allowed?.length) return schema;
  // Publish string choices in the MCP schema, including array item choices.
  if (param.type === "string") return z.enum(allowed);
  if (param.type === "array" && allowed.every((item) => typeof item === "string")) {
    return z.array(z.enum(allowed));
  }
  return schema.refine((value) => isAllowed(param, value), {
    message: `Value must be one of: ${allowed.join(", ")}`,
  });
}

/** A bound parameter is neither advertised nor accepted as caller input. */
export function buildCustomToolInputSchema(parameters: ParameterConfig[] = []) {
  const shape: Record<string, z.ZodType> = {};
  for (const { param, required } of customToolInputs(parameters)) {
    if (isBoundParameter(param)) continue;
    const field = fieldSchema(param).describe(param.description);
    // Zod reads inherited functions for missing keys such as "constructor".
    // Treat them as absent without changing the advertised parameter type.
    const inherited = Object.getOwnPropertyDescriptor(Object.prototype, param.name)?.value;
    const input = required ? field : field.optional();
    shape[param.name] = !required && inherited !== undefined
      ? z.preprocess(value => value === inherited ? undefined : value, input).optional()
      : input;
  }
  return parameters.some(isBoundParameter) ? z.strictObject(shape) : z.object(shape);
}

const CALLER_PARAMETER_FIELDS = ["name", "type", "description", "required", "default", "allowed_values"];
const BOUND_PARAMETER_FIELDS = ["name", "type", "from"];

/**
 * A field nothing reads must not load. A mistyped `from` (`form =
 * "principal.id"`) would otherwise leave an ordinary parameter, and let the
 * caller choose the identity.
 */
function rejectUnknownParameterFields(param: ParameterConfig, label: string): void {
  const bound = isBoundParameter(param);
  const allowed = bound ? BOUND_PARAMETER_FIELDS : CALLER_PARAMETER_FIELDS;
  const unknown = Object.keys(param).find((field) => !allowed.includes(field));
  if (unknown === undefined) return;
  throw new Error(
    bound
      ? `${label}: '${unknown}' cannot be used with 'from'. A parameter with 'from' has only ${BOUND_PARAMETER_FIELDS.join(", ")}.`
      : `${label}: unknown field '${unknown}'. Its fields are ${CALLER_PARAMETER_FIELDS.join(", ")}, ` +
        `or ${BOUND_PARAMETER_FIELDS.join(", ")} for a value taken from the principal.`
  );
}

function validateBoundParameter(param: BoundParameterConfig, label: string): void {
  const from: unknown = param.from;
  const isClaim =
    typeof from === "string" &&
    from.startsWith(CLAIM_PREFIX) &&
    CLAIM_NAME_PATTERN.test(from.slice(CLAIM_PREFIX.length));
  if (from !== PRINCIPAL_ID && !isClaim) {
    throw new Error(`${label} has invalid 'from'. Use "${PRINCIPAL_ID}" or "${CLAIM_PREFIX}<name>".`);
  }
  const types = isClaim ? ["string", "integer"] : ["string"];
  if (!types.includes(param.type)) {
    throw new Error(`${label}: a value from "${from}" must have type ${types.map((type) => `'${type}'`).join(" or ")}`);
  }
}

function validateParameter(toolName: string, param: ParameterConfig): void {
  if (!nonEmpty(param.name)) {
    throw new Error(`Tool '${toolName}' requires a non-empty string for each parameter's 'name' field`);
  }
  const label = `Tool '${toolName}', parameter '${param.name}'`;
  rejectUnknownParameterFields(param, label);
  if (!param.type) {
    throw new Error(`${label} missing 'type' field`);
  }
  if (!validTypes.includes(param.type)) {
    throw new Error(`${label} has invalid type '${param.type}'. Valid types: ${validTypes.join(", ")}`);
  }
  if (isBoundParameter(param)) {
    validateBoundParameter(param, label);
    return;
  }
  // MCP strips this key from the arguments before tool validation.
  if (param.name === "__proto__") {
    throw new Error(`${label}: MCP cannot carry '__proto__' as an argument. Rename the parameter.`);
  }
  if (!nonEmpty(param.description)) {
    throw new Error(`${label} requires a non-empty string for 'description'`);
  }

  if (param.required !== undefined && typeof param.required !== "boolean") {
    throw new Error(`${label}: required must be a boolean`);
  }
  const schema = schemas[param.type];
  if (param.default !== undefined && !schema.safeParse(param.default).success) {
    throw new Error(`${label}: default must match type '${param.type}'`);
  }

  const allowed = param.allowed_values;
  if (allowed === undefined) return;
  if (!Array.isArray(allowed)) {
    throw new Error(`${label}: allowed_values must be an array`);
  }
  if (allowed.length === 0) {
    throw new Error(`${label}: allowed_values cannot be empty`);
  }
  // Array choices constrain individual elements, whose schema accepts any type.
  if (param.type !== "array" && allowed.some(value => !schema.safeParse(value).success)) {
    throw new Error(`${label}: allowed_values must contain only values of type '${param.type}'`);
  }
  if (param.default !== undefined && !isAllowed(param, param.default)) {
    throw new Error(`${label}: default value '${param.default}' is not in allowed_values: ${allowed.join(", ")}`);
  }
}

export function validateCustomParameters(toolName: string, parameters: ParameterConfig[] = []): void {
  const seen = new Map<string, ParameterConfig>();
  for (const param of parameters) {
    validateParameter(toolName, param);
    const previous = seen.get(param.name);
    if (!previous) {
      seen.set(param.name, param);
      continue;
    }

    const label = `Tool '${toolName}', parameter '${param.name}'`;
    if (isBoundParameter(previous) || isBoundParameter(param)) {
      if (isBoundParameter(previous) && isBoundParameter(param)) continue;
      throw new Error(
        `${label}: a parameter the caller supplies ` +
          `cannot share its name with one that has 'from'. Rename one of them.`
      );
    }
    // One caller value is sent to every position. Choices are sets, regardless of order.
    if (previous.type !== param.type) {
      throw new Error(`${label}: repeated inputs must have the same type.`);
    }
    if (!isDeepStrictEqual(new Set(previous.allowed_values), new Set(param.allowed_values))) {
      throw new Error(`${label}: repeated inputs must have the same allowed_values.`);
    }
  }
}
