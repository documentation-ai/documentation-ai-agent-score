import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createScanFetcher } from '../assess';
import { checkAgentCard, checkAgentSkills } from '../checks/agentProtocols';
import { allowOnly, startFixtureSite, type FixtureRoute, type FixtureSite } from './fixtureServer';

/** The agent card and skill.md checks against a local docs site under /docs. */

const routes: Record<string, FixtureRoute> = {};
let site: FixtureSite;

beforeAll(async () => {
  site = await startFixtureSite(routes);
  routes['/robots.txt'] = { body: 'User-agent: *\nAllow: /\n' };
});

afterEach(() => {
  for (const path of Object.keys(routes)) if (path !== '/robots.txt') delete routes[path];
});

afterAll(async () => {
  await site.close();
});

function input() {
  const fetcher = createScanFetcher(Date.now() + 30_000, {
    validateUrl: allowOnly(site.origin),
    isAllowedAddress: () => true,
    minIntervalMs: 0,
  });
  const scopeRoot = `${site.origin}/docs`;
  return {
    http: fetcher,
    robots: fetcher.robots,
    target: {
      submittedUrl: scopeRoot,
      resolvedUrl: scopeRoot,
      scopeRoot,
      key: '127.0.0.1/docs',
      domain: '127.0.0.1',
      profile: 'developer-docs' as const,
      locale: null,
      version: null,
    },
    scopeRoot: new URL(`${scopeRoot}/`),
  };
}

const json = (body: unknown): FixtureRoute => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('checkAgentCard', () => {
  it('finds an agent card under the docs', async () => {
    routes['/docs/.well-known/agent-card.json'] = json({ name: 'Acme', url: `${site.origin}/docs/`, skills: [] });

    expect(await checkAgentCard(input())).toMatchObject({
      id: 'agent-card',
      title: 'Agent card is published',
      status: 'found',
      message: `Agent card found at ${site.origin}/docs/.well-known/agent-card.json.`,
    });
  });

  it('finds one at the site root when the docs live under a path, and at the older agent.json address', async () => {
    routes['/.well-known/agent-card.json'] = json({ name: 'Acme', url: `${site.origin}/` });
    expect((await checkAgentCard(input())).status).toBe('found');
    delete routes['/.well-known/agent-card.json'];

    routes['/.well-known/agent.json'] = json({ name: 'Acme', url: `${site.origin}/` });
    expect((await checkAgentCard(input())).evidence).toEqual([`${site.origin}/.well-known/agent.json`]);
  });

  it('reports a card missing, or one that is not an agent card, with the fix', async () => {
    routes['/.well-known/agent-card.json'] = json({ hello: 'world' });

    const check = await checkAgentCard(input());

    expect(check.status).toBe('missing');
    expect(check.fix).toContain('/.well-known/agent-card.json');
  });
});

describe('checkAgentSkills', () => {
  it('counts a skill.md published without an index', async () => {
    routes['/docs/skill.md'] = {
      headers: { 'content-type': 'text/markdown' },
      body: '---\nname: acme\ndescription: Take payments with Acme.\n---\n\n# Acme\n',
    };

    const check = await checkAgentSkills(input());

    expect(check.status).toBe('found');
    expect(check.message).toBe(`A skill.md is published at ${site.origin}/docs/skill.md.`);
  });

  it('does not count a page called skill.md that is not a skill, or one with an empty name', async () => {
    routes['/docs/skill.md'] = { headers: { 'content-type': 'text/markdown' }, body: '# Skills\n\nOur team skills.' };
    expect((await checkAgentSkills(input())).status).toBe('missing');

    routes['/docs/skill.md'] = {
      headers: { 'content-type': 'text/markdown' },
      body: '---\nname:\ndescription: Payments.\n---\n',
    };
    const check = await checkAgentSkills(input());
    expect(check.status).toBe('missing');
    expect(check.message).toContain(`${site.origin}/docs/skill.md`);
  });
});
