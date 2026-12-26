import type { ZodType } from 'zod';

/* eslint-disable @typescript-eslint/no-explicit-any -- walks Zod's untyped `_def` tree */

/**
 * OpenAI strict structured outputs require every property to be present, and the
 * SDK throws on `.optional()` / `.default()` fields that are not also nullable.
 *
 * Returns an equivalent schema in which those fields are sent as required and
 * nullable, and a `null` answer is read back as "omitted" (`undefined`, or the
 * field's default). Refinements, transforms and descriptions are kept.
 */
export function toStrictSchema(schema: ZodType): ZodType {
  const seen = new Map<any, any>();

  const convert = (node: any): any => {
    const known = seen.get(node);
    if (known) return known;
    const converted = convertNode(node, convert);
    seen.set(node, converted);
    return converted;
  };

  return convert(schema);
}

function convertNode(node: any, convert: (node: any) => any): any {
  const def = node._def;

  switch (def?.typeName) {
    case 'ZodObject': {
      const shape: Record<string, any> = {};
      for (const [key, field] of Object.entries(def.shape())) shape[key] = convert(field);
      return clone(node, { shape: () => shape });
    }

    case 'ZodOptional':
      // `.nullish()` is already accepted, and there `null` is a real value.
      if (node.isNullable()) return clone(node, { innerType: convert(def.innerType) });
      return nullAs(node, convert(def.innerType), () => undefined);

    case 'ZodDefault':
      // A nullable inner type must keep `null` distinct from the default.
      if (def.innerType.isNullable()) return describe(node, convert(def.innerType));
      return nullAs(node, convert(def.innerType), def.defaultValue);

    case 'ZodNullable':
    case 'ZodReadonly':
    case 'ZodCatch':
      return clone(node, { innerType: convert(def.innerType) });

    case 'ZodArray':
    case 'ZodBranded':
      return clone(node, { type: convert(def.type) });

    case 'ZodEffects':
      return clone(node, { schema: convert(def.schema) });

    case 'ZodUnion':
      return clone(node, { options: def.options.map(convert) });

    case 'ZodDiscriminatedUnion':
      return clone(node, {
        options: def.options.map(convert),
        optionsMap: new Map([...def.optionsMap].map(([key, option]) => [key, convert(option)])),
      });

    case 'ZodIntersection':
      return clone(node, { left: convert(def.left), right: convert(def.right) });

    case 'ZodTuple':
      return clone(node, {
        items: def.items.map(convert),
        rest: def.rest ? convert(def.rest) : def.rest,
      });

    case 'ZodRecord':
      return clone(node, { valueType: convert(def.valueType) });

    case 'ZodLazy':
      return clone(node, { getter: () => convert(def.getter()) });

    default:
      return node;
  }
}

function clone(node: any, changes: Record<string, unknown>): any {
  return new node.constructor({ ...node._def, ...changes });
}

function nullAs(node: any, inner: any, omitted: () => unknown): any {
  return describe(
    node,
    inner.nullable().transform((value: unknown) => value ?? omitted()),
  );
}

function describe(node: any, converted: any): any {
  const description: string | undefined = node._def.description;
  return description ? converted.describe(description) : converted;
}
