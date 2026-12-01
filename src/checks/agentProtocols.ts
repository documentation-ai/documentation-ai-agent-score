import type { AdditionalCheck } from '../report.types';
import { baseDomain } from '../target/scope';
import {
  fetchText,
  uniqueUrls,
  type BaseCheckInput,
  type CheckInput,
} from './checkInput';

/**
 * Newer agent interfaces a docs site can offer: llms-full.txt, an MCP server,
 * published agent skills and an agent card. Reported outside the score, with evidence:
 * their absence is not evidence of poor readiness, and adopting an optional
 * protocol earns no points.
 */

const JSON_OR_STREAM = 'application/json, text/event-stream';

export async function checkLlmsFullTxt(input: BaseCheckInput): Promise<AdditionalCheck> {
  const candidates = uniqueUrls([
    `${input.target.scopeRoot}/llms-full.txt`,
    `${input.scopeRoot.origin}/llms-full.txt`,
  ]);
  for (const url of candidates) {
    const result = await fetchText(input, url);
    if (!('response' in result) || result.response.status !== 200) continue;
    const type = result.response.headers.get('content-type') ?? '';
    if (type.includes('html') || result.body.trim().length < 200) continue;
    const size = result.response.truncated
      ? 'over 2 MB'
      : `${result.body.length.toLocaleString('en-US')} characters`;
    return protocolCheck('llms-full-txt', 'pass', `llms-full.txt found at ${result.response.url} (${size}).`, [
      result.response.url,
    ]);
  }
  return protocolCheck(
    'llms-full-txt',
    'fail',
    `No llms-full.txt found at ${candidates.join(' or ')}.`,
    [],
    'Publish /llms-full.txt with the full text of your docs in Markdown, so an agent can load everything in one request instead of crawling page by page.',
  );
}

export async function checkMcpServer(input: CheckInput): Promise<AdditionalCheck> {
  const found =
    (await firstMcpEndpoint(input, [
      ...advertisedMcpUrls(input.llmsTxt?.content ?? ''),
      `${input.target.scopeRoot}/mcp`,
      `${input.target.scopeRoot}/_mcp`,
      `${input.scopeRoot.origin}/mcp`,
    ])) ??
    (await findServerCard(input)) ??
    (await firstMcpEndpoint(input, mcpHostCandidates(input.scopeRoot.hostname)));

  if (found) return protocolCheck('mcp-server', 'pass', found.message, [found.url]);
  return protocolCheck(
    'mcp-server',
    'fail',
    'No MCP server was found for these docs.',
    [],
    'Offer a read-only MCP server with a search tool over your docs, and link it from llms.txt, so agents in Cursor, Claude and ChatGPT can query your docs directly.',
  );
}

interface FoundMcp {
  url: string;
  message: string;
}

async function firstMcpEndpoint(input: CheckInput, urls: string[]): Promise<FoundMcp | null> {
  for (const url of uniqueUrls(urls)) {
    const result = await fetchText(input, url, { accept: JSON_OR_STREAM });
    if (!('response' in result)) continue;
    const { response, body } = result;
    const answer = mcpAnswer(new URL(response.url), response.status, response.headers, body);
    if (answer === 'open') return { url: response.url, message: `An MCP server answers at ${response.url}.` };
    if (answer === 'sign-in') {
      return { url: response.url, message: `An MCP server answers at ${response.url}; agents need to sign in to use it.` };
    }
  }
  return null;
}

/** An MCP server card at /.well-known/mcp/server-card.json, under the docs or the site root. */
async function findServerCard(input: CheckInput): Promise<FoundMcp | null> {
  for (const root of docsAndOriginRoots(input)) {
    const result = await fetchText(input, `${root}/.well-known/mcp/server-card.json`, { accept: 'application/json' });
    if ('response' in result && result.response.status === 200 && isServerCard(result.body)) {
      return { url: result.response.url, message: `An MCP server is described at ${result.response.url}.` };
    }
  }
  return null;
}

/** MCP endpoints named in llms.txt: an mcp. host, or a path ending in /mcp or /_mcp. */
export function advertisedMcpUrls(llmsTxt: string): string[] {
  return (llmsTxt.match(/https?:\/\/[^\s)<>"'`]+/g) ?? [])
    .filter((link) => {
      try {
        const url = new URL(link);
        return url.hostname.startsWith('mcp.') || /\/_?mcp\/?$/.test(url.pathname);
      } catch {
        return false;
      }
    })
    .slice(0, 2);
}

/** Many companies run their MCP server on its own host, such as mcp.stripe.com. */
function mcpHostCandidates(hostname: string): string[] {
  const host = `mcp.${baseDomain(hostname)}`;
  return [`https://${host}`, `https://${host}/mcp`];
}

/**
 * How an endpoint answers a plain request: `open` when it speaks MCP, `sign-in`
 * when it is an MCP server that wants credentials first, otherwise null.
 */
export function mcpAnswer(url: URL, status: number, headers: Headers, body: string): 'open' | 'sign-in' | null {
  const type = headers.get('content-type') ?? '';
  if (type.includes('text/event-stream')) return status === 200 ? 'open' : null;
  const asksForToken = /bearer/i.test(headers.get('www-authenticate') ?? '');
  if (status === 401 && (asksForToken || (type.includes('json') && url.hostname.startsWith('mcp.')))) {
    return 'sign-in';
  }
  if (!type.includes('json')) return null;
  if (status === 200) return /"(jsonrpc|capabilities|serverInfo|protocolVersion)"/.test(body) ? 'open' : null;
  return [400, 405, 406].includes(status) && body.includes('"jsonrpc"') ? 'open' : null;
}

function isServerCard(body: string): boolean {
  try {
    const card = JSON.parse(body) as Record<string, unknown> | null;
    if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
    return 'serverInfo' in card || ('name' in card && ['remotes', 'endpoints', 'transport', 'tools'].some((key) => key in card));
  } catch {
    return false;
  }
}

export async function checkAgentSkills(input: BaseCheckInput): Promise<AdditionalCheck> {
  const roots = docsAndOriginRoots(input);
  const candidates = roots.flatMap((root) => [
    `${root}/.well-known/agent-skills/index.json`,
    `${root}/.well-known/skills/index.json`,
  ]);

  for (const url of candidates) {
    const result = await fetchText(input, url, { accept: 'application/json' });
    if (!('response' in result) || result.response.status !== 200) continue;
    const skills = skillCount(result.body);
    if (skills > 0) {
      return protocolCheck(
        'agent-skills',
        'pass',
        `${skills} agent skill${skills === 1 ? '' : 's'} published at ${result.response.url}.`,
        [result.response.url],
      );
    }
  }

  // A single skill.md at the root, which some sites publish without an index.
  const skillFiles = roots.map((root) => `${root}/skill.md`);
  for (const url of skillFiles) {
    const result = await fetchText(input, url, { accept: 'text/markdown' });
    if (!('response' in result) || result.response.status !== 200) continue;
    if (isSkillFile(result.body)) {
      return protocolCheck('agent-skills', 'pass', `A skill.md is published at ${result.response.url}.`, [
        result.response.url,
      ]);
    }
  }
  return protocolCheck(
    'agent-skills',
    'fail',
    `No agent skills index was found at /.well-known/agent-skills/index.json, and no skill.md at ${skillFiles.join(' or ')}.`,
    [],
    'Publish an Agent Skills index at /.well-known/agent-skills/index.json with a SKILL.md for your main tasks, or a single skill.md at the root of your docs, so agents can load task instructions without reading every page.',
  );
}

function skillCount(body: string): number {
  try {
    const parsed = JSON.parse(body) as { skills?: unknown[] } | unknown[];
    const list = Array.isArray(parsed) ? parsed : parsed?.skills;
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

/** A skill file opens with frontmatter naming and describing the skill (the Agent Skills specification). */
function isSkillFile(body: string): boolean {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body.trimStart())?.[1] ?? '';
  return /^name:[ \t]*\S/m.test(frontmatter) && /^description:[ \t]*\S/m.test(frontmatter);
}

/**
 * An A2A agent card at /.well-known/agent-card.json, under the docs or the site
 * root, or at /.well-known/agent.json, where A2A 0.2 and earlier put it.
 */
export async function checkAgentCard(input: BaseCheckInput): Promise<AdditionalCheck> {
  const candidates = [
    ...docsAndOriginRoots(input).map((root) => `${root}/.well-known/agent-card.json`),
    `${input.scopeRoot.origin}/.well-known/agent.json`,
  ];
  for (const url of candidates) {
    const result = await fetchText(input, url, { accept: 'application/json' });
    if (!('response' in result) || result.response.status !== 200) continue;
    if (isAgentCard(result.body)) {
      return protocolCheck('agent-card', 'pass', `Agent card found at ${result.response.url}.`, [result.response.url]);
    }
  }
  return protocolCheck(
    'agent-card',
    'fail',
    `No agent card found at ${candidates.join(' or ')}.`,
    [],
    'Publish an A2A agent card at /.well-known/agent-card.json with your site name, description and skills, so agents can discover what your product offers in one request.',
  );
}

/**
 * An agent card names its agent, and says where to reach it or what it can do:
 * a JSON object with a name and a url or a skills list. Anything else served at
 * the address, such as a page or an error document, is not one.
 */
function isAgentCard(body: string): boolean {
  try {
    const card = JSON.parse(body) as unknown;
    if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
    const { name, skills, url } = card as { name?: unknown; skills?: unknown; url?: unknown };
    return typeof name === 'string' && name.trim() !== '' && (Array.isArray(skills) || typeof url === 'string');
  } catch {
    return false;
  }
}

/** The docs' own root, then the site's origin when the docs live under a path. */
function docsAndOriginRoots(input: BaseCheckInput): string[] {
  return uniqueUrls([input.target.scopeRoot, input.scopeRoot.origin]);
}

const TITLES: Record<string, string> = {
  'llms-full-txt': 'llms-full.txt is available',
  'mcp-server': 'MCP server is discoverable',
  'agent-skills': 'Agent skills are published',
  'agent-card': 'Agent card is published',
};

function protocolCheck(
  id: string,
  status: 'pass' | 'fail',
  message: string,
  evidence: string[],
  fix?: string,
): AdditionalCheck {
  return {
    id,
    title: TITLES[id],
    status: status === 'pass' ? 'found' : 'missing',
    message,
    ...(fix && { fix }),
    ...(evidence.length && { evidence }),
  };
}
