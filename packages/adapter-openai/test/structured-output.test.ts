import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PlanSchema } from 'two-layer-cake';
import { OpenAIAdapter } from '../src/openai-adapter.js';

// Runs against the real SDK and its real `zodResponseFormat`; only fetch is stubbed.

/* eslint-disable @typescript-eslint/no-explicit-any */
function stubAnswer(answer: unknown): any[] {
  const requests: any[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
    requests.push(JSON.parse(init.body));
    const body = {
      id: 'x',
      object: 'chat.completion',
      created: 1,
      model: 'gpt-4o',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify(answer) },
        },
      ],
    };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  return requests;
}

const ask = (schema: any): Promise<any> =>
  new OpenAIAdapter({ apiKey: 'test', model: 'gpt-4o' }).completeStructured(
    [{ role: 'user', content: 'hi' }],
    schema,
  );

describe('completeStructured() with the real OpenAI SDK', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts the planner schema and reads null as omitted', async () => {
    const requests = stubAnswer({
      interpretation: 'i',
      subtasks: [
        {
          id: 'a',
          description: 'd',
          agentType: 'analyzer',
          dependsOn: null,
          priority: null,
          estimatedComplexity: null,
          contextFromPrevious: 'ctx',
        },
      ],
      reasoning: null,
    });

    expect(await ask(PlanSchema)).toEqual({
      interpretation: 'i',
      subtasks: [
        {
          id: 'a',
          description: 'd',
          agentType: 'analyzer',
          dependsOn: [],
          priority: 'medium',
          contextFromPrevious: 'ctx',
        },
      ],
    });

    const schema = requests[0].response_format.json_schema.schema;
    expect(schema.required).toEqual(['interpretation', 'subtasks', 'reasoning']);
    expect(schema.properties.subtasks.items.required).toHaveLength(7);
    expect(JSON.stringify(schema)).not.toContain('"default"');
  });

  it('keeps null where the schema allows it', async () => {
    stubAnswer({ a: null, b: null, c: null });
    const schema = z.object({
      a: z.string().nullable(),
      b: z.string().nullish(),
      c: z.string().nullable().default('x'),
    });
    expect(await ask(schema)).toEqual({ a: null, b: null, c: null });
  });

  it('keeps refinements, transforms and descriptions', async () => {
    const schema = z
      .object({
        n: z.number().optional().describe('count'),
        s: z.string().transform((s) => s.length),
      })
      .refine((v) => v.n === undefined, 'n must be omitted');

    const requests = stubAnswer({ n: null, s: 'abc' });
    expect(await ask(schema)).toEqual({ s: 3 });
    expect(JSON.stringify(requests[0].response_format)).toContain('"description":"count"');

    stubAnswer({ n: 1, s: 'abc' });
    await expect(ask(schema)).rejects.toThrow('n must be omitted');
  });

  it('converts nested containers and recursive schemas', async () => {
    const inner = z.object({ o: z.string().optional() });
    const node: z.ZodTypeAny = z.lazy(() =>
      z.object({ v: z.string().optional(), kids: z.array(node) }),
    );
    const schema = z.object({
      tuple: z.tuple([inner]),
      union: z.union([inner, z.string()]),
      tagged: z.discriminatedUnion('t', [
        z.object({ t: z.literal('a'), o: z.string().optional() }),
        z.object({ t: z.literal('b') }),
      ]),
      both: z.intersection(inner, z.object({ p: z.number().default(1) })),
      ro: inner.readonly(),
      node,
    });
    stubAnswer({
      tuple: [{ o: null }],
      union: { o: null },
      tagged: { t: 'a', o: null },
      both: { o: null, p: null },
      ro: { o: null },
      node: { v: null, kids: [{ v: 'x', kids: [] }] },
    });

    const result = await ask(schema);
    expect(result).toEqual({
      tuple: [{}],
      union: {},
      tagged: { t: 'a' },
      both: { p: 1 },
      ro: {},
      node: { kids: [{ v: 'x', kids: [] }] },
    });
  });
});
