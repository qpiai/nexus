/**
 * Minimal JSON-schema validator for tool arguments (object schemas only).
 * Supports: type (string|number|integer|boolean|object|array), required,
 * enum, properties, items, additionalProperties:false. Enough to reject
 * malformed or hallucinated tool arguments before anything executes.
 */

export interface JsonSchema {
  type: 'object';
  properties: Record<string, PropSchema>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface PropSchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: PropSchema;
  properties?: Record<string, PropSchema>;
  required?: string[];
}

export type ValidationResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

function typeOk(spec: PropSchema, value: unknown): boolean {
  switch (spec.type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

function checkValue(spec: PropSchema, value: unknown, path: string): string | null {
  if (!typeOk(spec, value)) return `${path} must be ${spec.type}`;
  if (spec.enum && !spec.enum.includes(value as never)) return `${path} must be one of ${spec.enum.join(', ')}`;
  if (spec.type === 'array' && spec.items) {
    for (let i = 0; i < (value as unknown[]).length; i++) {
      const err = checkValue(spec.items, (value as unknown[])[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  if (spec.type === 'object' && spec.properties) {
    const obj = value as Record<string, unknown>;
    for (const key of spec.required ?? []) if (!(key in obj)) return `${path}.${key} is required`;
    for (const key of Object.keys(obj)) {
      const sub = spec.properties[key];
      if (!sub) return `${path}.${key} is not allowed`;
      const err = checkValue(sub, obj[key], `${path}.${key}`);
      if (err) return err;
    }
  }
  return null;
}

export function validateArgs(schema: JsonSchema, input: unknown): ValidationResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'arguments must be a JSON object' };
  }
  const obj = input as Record<string, unknown>;
  for (const key of schema.required ?? []) {
    if (!(key in obj)) return { ok: false, error: `${key} is required` };
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(obj)) {
      if (!schema.properties[key]) return { ok: false, error: `${key} is not an allowed argument` };
    }
  }
  for (const key of Object.keys(obj)) {
    const spec = schema.properties[key];
    if (!spec) continue;
    const err = checkValue(spec, obj[key], key);
    if (err) return { ok: false, error: err };
  }
  return { ok: true, value: obj };
}
