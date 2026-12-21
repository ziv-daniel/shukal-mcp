import { readdirSync, readFileSync } from 'node:fs';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

const frontMatter = z.object({
  name: z.string().regex(/^[a-z]+(-[a-z]+)*$/u),
  description: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/u),
});

/** One usage skill: `skills/<name>/SKILL.md`, Markdown with `name`, `description` and `version` front matter. */
export interface Skill {
  name: string;
  description: string;
  version: string;
  /** The whole file, front matter included (served as the resource). */
  text: string;
  /** The Markdown after the front matter (served as the prompt). */
  body: string;
}

/** `skills/` next to `src/` and `dist/` alike, so the dev run, the build and the Docker image read the same files. */
export const SKILLS_DIR = new URL('../skills/', import.meta.url);

export const skillUri = (name: string) => `skill://${name}/SKILL.md`;

/** Reads the `key: value` lines between the opening and closing `---`. Throws on a file without them. */
export function parseSkill(text: string): Skill {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(text);
  if (!match) throw new Error('SKILL.md has no front matter');
  const fields = Object.fromEntries(
    match[1].split('\n').map(line => {
      const at = line.indexOf(':');
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
  );
  return { ...frontMatter.parse(fields), text, body: match[2].trim() };
}

/** A skill is addressed by its folder, so its `name` must be the same. */
export function loadSkill(folder: string, text: string): Skill {
  const skill = parseSkill(text);
  if (skill.name !== folder) throw new Error(`skills/${folder}/SKILL.md is named ${skill.name}`);
  return skill;
}

/** Read once at start-up: a missing or broken skill file stops the server instead of serving partial guidance. */
export const SKILLS: readonly Skill[] = readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => loadSkill(entry.name, readFileSync(new URL(`${entry.name}/SKILL.md`, SKILLS_DIR), 'utf8')))
  .sort((a, b) => a.name.localeCompare(b.name));

/** Each skill as an MCP prompt (the guidance as one user message) and as a `skill://` Markdown resource. */
export function registerSkills(server: McpServer): void {
  for (const skill of SKILLS) {
    server.registerPrompt(skill.name, { title: skill.name, description: skill.description }, () => ({
      description: skill.description,
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: skill.body } }],
    }));
    server.registerResource(
      skill.name,
      skillUri(skill.name),
      { title: skill.name, description: skill.description, mimeType: 'text/markdown' },
      uri => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: skill.text }] }),
    );
  }
}

const skillNames = SKILLS.map(skill => skill.name) as [string, ...string[]];
export const usageGuideInput = z.object({
  name: z.enum(skillNames).optional().describe('A skill name from the list. Leave out to list the skills.'),
});

/** The get_usage_guide tool: the skill list, or one skill's Markdown. The third way the same files are served. */
export function usageGuide({ name }: z.infer<typeof usageGuideInput>): CallToolResult {
  const skill = SKILLS.find(item => item.name === name);
  if (skill) return { content: [{ type: 'text', text: skill.body }] };
  const skills = SKILLS.map(item => ({ name: item.name, description: item.description, version: item.version, uri: skillUri(item.name) }));
  return {
    content: [{ type: 'text', text: `Usage skills. Call get_usage_guide with a name to read one.\n${JSON.stringify({ skills })}` }],
    structuredContent: { skills },
  };
}
