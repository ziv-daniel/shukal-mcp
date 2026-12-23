import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadSkill, parseSkill, SKILLS_DIR, skillUri } from '../src/skills.js';
import { connect, SKILL_NAMES, SKILL_SECTIONS, startServer } from './helpers.js';

let server: Awaited<ReturnType<typeof startServer>>;
let client: Awaited<ReturnType<typeof connect>>;
beforeAll(async () => {
  server = await startServer({});
  client = await connect(server.url);
});
afterAll(() => server.close());

const file = (name: string) => readFileSync(new URL(`${name}/SKILL.md`, SKILLS_DIR), 'utf8');

describe('skills over MCP, without a token', () => {
  it('lists exactly the skills on disk, as prompts and as resources', async () => {
    const { prompts } = await client.listPrompts();
    const { resources } = await client.listResources();
    expect(readdirSync(SKILLS_DIR).sort()).toEqual(SKILL_NAMES);
    expect(prompts.map(prompt => prompt.name).sort()).toEqual(SKILL_NAMES);
    expect(resources.map(resource => resource.uri).sort()).toEqual(SKILL_NAMES.map(skillUri));
  });

  it.each(SKILL_NAMES)('returns the file text of %s from both', async name => {
    const prompt = await client.getPrompt({ name });
    expect(prompt.messages).toEqual([{ role: 'user', content: { type: 'text', text: parseSkill(file(name)).body } }]);
    const { contents } = await client.readResource({ uri: skillUri(name) });
    expect(contents).toEqual([{ uri: skillUri(name), mimeType: 'text/markdown', text: file(name) }]);
  });

  it('calls no Shukal API to serve them', () => expect(server.api.calls).toEqual([]));
});

describe('get_usage_guide, without a token', () => {
  it('is read-only, idempotent and closed-world', async () => {
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === 'get_usage_guide')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('lists every skill with its description, version and skill:// uri', async () => {
    const result = await client.callTool({ name: 'get_usage_guide', arguments: {} });
    expect(result.isError).toBeFalsy();
    const expected = SKILL_NAMES.map(name => {
      const { description, version } = parseSkill(file(name));
      return { name, description, version, uri: skillUri(name) };
    });
    expect(result.structuredContent).toEqual({ skills: expected });
  });

  it.each(SKILL_NAMES)('returns the full Markdown of %s', async name => {
    const result = await client.callTool({ name: 'get_usage_guide', arguments: { name } });
    expect(result.content).toEqual([{ type: 'text', text: parseSkill(file(name)).body }]);
  });

  it('refuses a name that is not a skill', async () => {
    const result = await client.callTool({ name: 'get_usage_guide', arguments: { name: 'no-such-skill' } });
    expect(result.isError).toBe(true);
  });

  it('is named in the server instructions', () => expect(client.getInstructions()).toContain('get_usage_guide'));

  it.each(['create_list', 'add_items', 'compare_prices'])('is named once in the description of %s', async name => {
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === name)?.description?.match(/get_usage_guide/gu)).toHaveLength(1);
  });

  it('calls no Shukal API', () => expect(server.api.calls).toEqual([]));
});

describe.each(SKILL_NAMES)('%s', name => {
  it('has valid front matter, named like its folder', () => expect(parseSkill(file(name)).name).toBe(name));

  it('has every required section', () => {
    const headings = [...file(name).matchAll(/^## (.+)$/gmu)].map(match => match[1]);
    expect(headings).toEqual(expect.arrayContaining(SKILL_SECTIONS));
  });

  it('never sends the human to create a key: a lost connection is reconnected', () =>
    expect(file(name)).not.toMatch(/חיבור MCP|access key|create a (?:new )?token/u));

  it('names only tools the server has (every lower snake_case word is a tool name)', async () => {
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    const named = [...new Set(file(name).match(/\b[a-z]+(?:_[a-z]+)+\b/gu))];
    expect(named.length).toBeGreaterThan(0);
    expect(tools).toEqual(expect.arrayContaining(named));
  });

  it('links only to skills that exist', () => {
    expect(SKILL_NAMES).toEqual(expect.arrayContaining(file(name).match(/\bshukal(?:-[a-z]+)+/gu) ?? []));
  });
});

it.each(['no front matter', '---\nname: a\nversion: 1.0.0\n---\nx', '---\nname: a\ndescription: b\nversion: x\n---\nx'])(
  'refuses a broken skill file: %j',
  text => expect(() => parseSkill(text)).toThrow(),
);

it('reads a file with CRLF line ends', () => {
  const [name] = SKILL_NAMES;
  expect(parseSkill(file(name).replaceAll('\n', '\r\n')).name).toBe(name);
});

it('refuses a skill whose name is not its folder', () => {
  const [name, other] = SKILL_NAMES;
  expect(() => loadSkill(other, file(name))).toThrow(other);
});
