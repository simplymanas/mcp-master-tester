// Unit tests for public/evals.js: the cases file, the tool list sent to the model, and grading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCases, unknownTools, toApiTools, checkCallArgs, judgeCase, countEval, countUnknownArgs, passRate, mixUps, caseLabel, parseModel, toOpenAITools, fromOpenAI, lockfileTools, differences } from '../public/evals.js';

const toolUse = (name, input = {}) => ({ stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '' }, { type: 'tool_use', id: 't1', name, input }] });
const text = (s) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: s }] });
const one = (c) => parseCases(JSON.stringify([c])).cases[0];

test('parseCases: an array or { model, cases }, with expect as a name, a list or null', () => {
  const plain = parseCases('[{"prompt":"Weather in Paris?","expect":"get_weather"}]');
  assert.equal(plain.model, null);
  assert.deepEqual(plain.cases, [{ name: null, prompt: 'Weather in Paris?', expect: ['get_weather'], args: null }]);
  const full = parseCases(JSON.stringify({ model: 'claude-sonnet-5-5', cases: [
    { name: 'either', prompt: 'p', expect: ['a', 'b'], args: { id: 1 } },
    { prompt: 'hello', expect: null },
  ] }));
  assert.equal(full.model, 'claude-sonnet-5-5');
  assert.deepEqual(full.cases.map((c) => c.expect), [['a', 'b'], null]);
});

test('parseCases explains what is wrong, and where', () => {
  assert.throws(() => parseCases('{'), /not valid JSON/);
  assert.throws(() => parseCases('{"tests": []}'), /array of cases/);
  assert.throws(() => parseCases('[]'), /no cases/);
  assert.throws(() => parseCases('[{"expect":"a"}]'), /case 1 needs a "prompt"/);
  assert.throws(() => parseCases('[{"prompt":"p","expect":"a"},{"prompt":"q"}]'), /case 2 needs "expect"/);
  assert.throws(() => parseCases('[{"prompt":"p","expect":[]}]'), /"expect" must be/);
  assert.throws(() => parseCases('[{"prompt":"p","expect":null,"args":{"a":1}}]'), /"args" needs a tool/);
  assert.throws(() => parseCases('[{"prompt":"p","expect":"a","args":[1]}]'), /"args" must be an object/);
  assert.throws(() => parseCases('{"model":"","cases":[{"prompt":"p","expect":"a"}]}'), /"model" must be/);
});

test('unknownTools catches expected names the server lacks', () => {
  const { cases } = parseCases('[{"prompt":"p","expect":["get_user","getUser"]},{"prompt":"q","expect":null}]');
  assert.deepEqual(unknownTools(cases, [{ name: 'get_user' }]), ['getUser']);
});

test('toApiTools: name, description and an object input_schema; odd names renamed and mapped back', () => {
  const { tools, fromApi } = toApiTools([
    { name: 'get_weather', description: 'Weather.', inputSchema: { type: 'object', properties: { city: { type: 'string' } } }, annotations: { readOnlyHint: true } },
    { name: 'files.read', inputSchema: undefined },
    { name: 'files/read' },
  ]);
  assert.deepEqual(tools[0], { name: 'get_weather', description: 'Weather.', input_schema: { type: 'object', properties: { city: { type: 'string' } } } });
  assert.deepEqual(tools.map((t) => t.name), ['get_weather', 'files_read', 'files_read_2']);
  assert.deepEqual(tools[1].input_schema, { type: 'object' });
  assert.equal(fromApi.get('files_read_2'), 'files/read');
  assert.equal(judgeCase(one({ prompt: 'p', expect: 'files/read' }), toolUse('files_read_2'), fromApi).status, 'pass');
});

test('judgeCase: the right tool passes, another tool or none fails, and says what happened', () => {
  const c = one({ prompt: 'Weather in Paris?', expect: 'get_weather' });
  assert.deepEqual(judgeCase(c, toolUse('get_weather')), { status: 'pass', chose: 'get_weather', args: {}, msg: 'called "get_weather"' });
  assert.equal(judgeCase(c, toolUse('get_forecast')).msg, 'called "get_forecast", expected "get_weather"');
  assert.equal(judgeCase(c, text('Which city?')).msg, 'called no tool, expected "get_weather". It said: "Which city?"');
  assert.equal(judgeCase(one({ prompt: 'p', expect: ['a', 'b'] }), toolUse('b')).status, 'pass');
});

test('judgeCase: a null case passes only when no tool is called', () => {
  const c = one({ prompt: 'Hello', expect: null });
  assert.equal(judgeCase(c, text('Hi!')).status, 'pass');
  assert.equal(judgeCase(c, toolUse('get_weather')).msg, 'called "get_weather", but no tool should be called');
});

test('judgeCase: arguments match on the keys given, strings ignoring case', () => {
  const c = one({ prompt: 'p', expect: 'get_weather', args: { city: 'Paris', days: 3, filter: { units: 'C' } } });
  assert.equal(judgeCase(c, toolUse('get_weather', { city: ' paris ', days: 3, filter: { units: 'c', extra: 1 }, other: true })).status, 'pass');
  assert.equal(judgeCase(c, toolUse('get_weather', { city: 'Oslo', filter: { units: 'C' } })).msg,
    'called "get_weather", but "city" was "Oslo" (expected "Paris"); "days" was not set (expected 3)');
  assert.equal(judgeCase(one({ prompt: 'p', expect: 'a', args: { ids: [1, 2] } }), toolUse('a', { ids: [1, 2, 3] })).status, 'fail');
});

test('judgeCase: a refusal or a cut-off answer is an error, not a wrong choice', () => {
  const c = one({ prompt: 'p', expect: 'a' });
  assert.equal(judgeCase(c, { stop_reason: 'refusal', content: [] }).status, 'error');
  assert.equal(judgeCase(c, { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '' }] }).status, 'error');
});

test('counts, pass rate and mix-ups', () => {
  const { cases } = parseCases(JSON.stringify([
    { prompt: '1', expect: 'get_forecast' }, { prompt: '2', expect: 'get_forecast' }, { prompt: '3', expect: 'a' }, { prompt: '4', expect: null },
  ]));
  const results = [judgeCase(cases[0], toolUse('get_weather')), judgeCase(cases[1], toolUse('get_weather')), judgeCase(cases[2], toolUse('a')), { status: 'error', chose: null }];
  const counts = countEval(results);
  assert.deepEqual(counts, { pass: 1, fail: 2, error: 1 });
  assert.equal(passRate(counts), 25);
  assert.equal(passRate({ pass: 2, fail: 1, error: 0 }), 66, 'rounded down, so 66% never passes a 67% bar');
  assert.deepEqual(mixUps(cases, results), [{ pair: 'get_forecast → get_weather', n: 2 }]);
  assert.deepEqual(cases.map(caseLabel), ['get_forecast', 'get_forecast', 'a', '(no tool)']);
});

test('parseModel: "openai:" goes to OpenAI, anything else to Anthropic', () => {
  assert.deepEqual(parseModel('openai:gpt-test'), { provider: 'openai', model: 'gpt-test', label: 'openai:gpt-test' });
  assert.deepEqual(parseModel(' claude-opus-5-5 '), { provider: 'anthropic', model: 'claude-opus-5-5', label: 'claude-opus-5-5' });
  assert.throws(() => parseModel('openai:'), /names no model/);
});

test('fromOpenAI turns a Chat Completions answer into the shape judgeCase grades', () => {
  const c = { name: null, prompt: 'x', expect: ['get_weather'], args: { city: 'pune' } };
  const call = (args, finish = 'tool_calls') => ({ choices: [{ finish_reason: finish, message: { content: null, tool_calls: [{ type: 'function', function: { name: 'get_weather', arguments: args } }] } }] });
  assert.equal(judgeCase(c, fromOpenAI(call('{"city":"Pune"}'))).status, 'pass');
  assert.match(judgeCase(c, fromOpenAI(call('{not json'))).msg, /"city" was not set/, 'arguments that are not JSON count as none');
  assert.equal(judgeCase(c, fromOpenAI(call('{"city":"Pune"}', 'stop'))).status, 'pass', 'some endpoints finish with "stop" after a tool call');
  assert.equal(fromOpenAI({ choices: [{ finish_reason: 'stop', message: { refusal: 'No.' } }] }).stop_reason, 'refusal');
  assert.match(judgeCase(c, fromOpenAI({ choices: [{ finish_reason: 'stop', message: { content: 'Sunny, probably.' } }] })).msg, /called no tool.*It said: "Sunny, probably\."/);
  assert.equal(fromOpenAI({ choices: [{ finish_reason: 'length', message: { content: '' } }] }).stop_reason, 'max_tokens');
  assert.deepEqual(toOpenAITools([{ name: 'a', description: 'A.', input_schema: { type: 'object' } }]), [{ type: 'function', function: { name: 'a', description: 'A.', parameters: { type: 'object' } } }]);
});

test('lockfileTools labels another server\'s tools, so a clash can\'t pass as the right pick', () => {
  const extra = lockfileTools({ tools: { get_weather: { description: 'Other.', inputSchema: { type: 'object' } } } }, 'other.lock.json');
  assert.deepEqual(extra.map((t) => [t.name, t.label]), [['get_weather', 'other.lock.json/get_weather']]);
  const api = toApiTools([{ name: 'get_weather', inputSchema: { type: 'object' } }, ...extra]);
  assert.deepEqual(api.tools.map((t) => t.name), ['get_weather', 'get_weather_2']);
  assert.equal(api.fromApi.get('get_weather_2'), 'other.lock.json/get_weather');
  const c = { name: null, prompt: 'x', expect: ['get_weather'], args: null };
  assert.equal(judgeCase(c, { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'get_weather_2', input: {} }] }, api.fromApi).status, 'fail');
});

test('differences: cases where runs disagree', () => {
  const r = (status, chose = null) => ({ status, chose });
  const runs = [{ results: [r('pass', 'a'), r('fail', 'b'), r('fail', 'b'), r('pass', 'a')] }, { results: [r('pass', 'a'), r('fail', 'c'), r('fail', 'b'), r('fail', 'z')] }];
  assert.deepEqual(differences(runs).map((d) => d.i), [1, 3]);
});

test('checkCallArgs: required, type (including integer and array types), enum (strict), and unknown params', () => {
  const schema = {
    type: 'object',
    properties: {
      city: { type: 'string', enum: ['Pune', 'Oslo'] },
      days: { type: 'integer' },
      note: { type: ['string', 'null'] },
      ratio: { type: 'number' },
      dryRun: { type: 'boolean' },
      tags: { type: 'array' },
      meta: { type: 'object' },
      choice: { enum: [{ a: 1 }, [2, 3]] },
    },
    required: ['city', 'days'],
  };

  assert.deepEqual(checkCallArgs({ city: 'Pune', days: 3, note: null, ratio: 1.5, dryRun: false, tags: [], meta: {}, choice: { a: 1 } }, schema), { errors: [], unknown: [] });
  assert.deepEqual(checkCallArgs(null, schema).errors, ['"city" is required', '"days" is required']);
  assert.deepEqual(checkCallArgs({ city: 'pune', days: 1.5, note: 42, tags: 'x' }, schema).errors, [
    '"city" was "pune" (expected one of "Pune", "Oslo")',
    '"days" was number 1.5 (expected integer)',
    '"note" was number 42 (expected string or null)',
    '"tags" was string "x" (expected array)',
  ]);
  assert.deepEqual(checkCallArgs({ city: 'Pune', days: 2, choice: { a: 2 } }, schema).errors, ['"choice" was {"a":2} (expected one of {"a":1}, [2,3])']);
  assert.deepEqual(checkCallArgs({ city: 'Pune', days: 2, units: 'C', extra: true }, schema), { errors: [], unknown: ['units', 'extra'] });
  assert.deepEqual(checkCallArgs({ anything: 1 }, { type: 'object' }), { errors: [], unknown: [] }, 'unconstrained schema without properties skips unknown warning');
  assert.deepEqual(checkCallArgs({ anything: 1 }, { type: 'object', additionalProperties: false }), { errors: ['"anything" is not a parameter of this tool'], unknown: [] });
  assert.deepEqual(checkCallArgs({ city: 'Pune', days: 2, units: 'C' }, { ...schema, additionalProperties: false }), { errors: ['"units" is not a parameter of this tool'], unknown: [] },
    'with additionalProperties: false an invented name fails instead of warning');
});

test('judgeCase: validates chosen tool inputSchema and reports invented params separately', () => {
  const weatherSchema = {
    type: 'object',
    properties: {
      city: { type: 'string', enum: ['Pune', 'Oslo'] },
      days: { type: 'integer' },
    },
    required: ['city'],
  };
  const schemas = new Map([['get_weather', weatherSchema]]);
  const c = one({ prompt: 'Weather in Pune?', expect: 'get_weather' });

  const warned = judgeCase(c, toolUse('get_weather', { city: 'Pune', metric: true, bogus: 1 }), new Map(), schemas);
  assert.deepEqual(warned, { status: 'pass', chose: 'get_weather', args: { city: 'Pune', metric: true, bogus: 1 }, unknownArgs: ['metric', 'bogus'], msg: 'called "get_weather"' });

  const missing = judgeCase(c, toolUse('get_weather', {}), new Map(), schemas);
  assert.equal(missing.status, 'fail');
  assert.match(missing.msg, /"city" is required/);

  const badEnum = judgeCase(c, toolUse('get_weather', { city: 'pune', days: '3', extra: 1 }), new Map(), schemas);
  assert.equal(badEnum.status, 'fail');
  assert.deepEqual(badEnum.unknownArgs, ['extra']);
  assert.match(badEnum.msg, /"city" was "pune" \(expected one of "Pune", "Oslo"\)/);
  assert.match(badEnum.msg, /"days" was string "3" \(expected integer\)/);

  assert.equal(countUnknownArgs([warned, missing, badEnum]), 3);

  const strict = new Map([['get_weather', { ...weatherSchema, additionalProperties: false }]]);
  const invented = judgeCase(c, toolUse('get_weather', { city: 'Pune', metric: true }), new Map(), strict);
  assert.equal(invented.status, 'fail');
  assert.equal(invented.unknownArgs, undefined);
  assert.equal(invented.msg, 'called "get_weather", but "metric" is not a parameter of this tool');
});
