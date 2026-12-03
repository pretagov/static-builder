// Run with: node --test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { replaceEdgeRules, checkRedirects, purgeZone, checkFrontPageFresh, EDGE_RULE_LIMIT } from './publish.mjs';
import { planRedirectRules } from './redirects.mjs';

const site = { origin: 'https://example.org', hosts: ['example.org'] };

/** A pull zone's edge rules behind a stand-in for the Bunny API. */
function fakeZone(rules) {
  const state = { rules: rules.map((r, i) => ({ Guid: `g${i}`, ...r })), calls: [] };
  const api = async (path, { method = 'GET', body } = {}) => {
    state.calls.push(`${method} ${path}`);
    if (method === 'GET') return { EdgeRules: state.rules };
    if (method === 'DELETE') {
      const guid = path.split('/').pop();
      state.rules = state.rules.filter((r) => r.Guid !== guid);
      return null;
    }
    state.rules.push({ Guid: `new${state.rules.length}`, ...body });
    return null;
  };
  return { api, state };
}

test('replaces the rules it owns and leaves the site\'s others alone', async () => {
  const { api, state } = fakeZone([
    { Description: 'Force SSL', ActionType: 0 },
    { Description: 'redirects.json: /old -> /gone', ActionType: 1 },
    { Description: 'redirect: -> /company', ActionType: 1 }, // an earlier sync's tag
  ]);
  const planned = planRedirectRules([['/security', '/features/security']], site);
  await replaceEdgeRules(api, 1, planned);

  const descriptions = state.rules.map((r) => r.Description).sort();
  assert.deepEqual(descriptions, ['Force SSL', 'redirects.json: /security -> /features/security']);
});

test('refuses, before removing anything, a set that would pass Bunny\'s rule limit', async () => {
  const others = Array.from({ length: EDGE_RULE_LIMIT - 1 }, (_, i) => ({ Description: `site rule ${i}` }));
  const { api, state } = fakeZone([...others, { Description: 'redirects.json: /a -> /b' }]);
  const planned = planRedirectRules([['/x', '/one'], ['/y', '/two']], site);

  await assert.rejects(() => replaceEdgeRules(api, 1, planned), /limit/);
  assert.deepEqual(state.calls, ['GET /pullzone/1'], 'nothing was deleted or added');
});

/** Responses keyed by URL, as fetch with redirect: 'manual' would see them. */
function fakeFetch(responses) {
  return async (url) => {
    const r = responses[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return { status: r.status, headers: { get: (h) => (h.toLowerCase() === 'location' ? r.location ?? null : null) } };
  };
}

test('a redirect that answers with Plone\'s status and target passes', async () => {
  const fetchFn = fakeFetch({ 'https://example.org/security': { status: 302, location: 'https://example.org/features/security' } });
  await checkRedirects(fetchFn, [['/security', '/features/security']], [], site.origin, { attempts: 1 });
});

test('a redirect with the wrong status fails, saying which', async () => {
  const fetchFn = fakeFetch({ 'https://example.org/security': { status: 301, location: 'https://example.org/features/security' } });
  await assert.rejects(
    () => checkRedirects(fetchFn, [['/security', '/features/security']], [], site.origin, { attempts: 1 }),
    /\/security .*301.*want 302/,
  );
});

test('an alias host must send its path on to the origin with a 301', async () => {
  const ok = fakeFetch({ 'https://www.example.co.uk/blog': { status: 301, location: 'https://www.example.com/blog' } });
  await checkRedirects(ok, [], ['www.example.co.uk'], 'https://www.example.com', { attempts: 1 });
  const lost = fakeFetch({ 'https://www.example.co.uk/blog': { status: 301, location: 'https://www.example.com/' } });
  await assert.rejects(
    () => checkRedirects(lost, [], ['www.example.co.uk'], 'https://www.example.com', { attempts: 1 }),
    /www\.example\.co\.uk/,
  );
});

test('the purge clears the whole pull zone, not a URL pattern', async () => {
  // A wildcard URL purge (https://<zone>.b-cdn.net/*) answered 200 yet left /
  // and other pages cached at the edge from before the build (inka.sh,
  // 2026-12-03): the zone's own purge clears everything it holds.
  const calls = [];
  await purgeZone(async (path, { method = 'GET' } = {}) => { calls.push(`${method} ${path}`); return null; }, 42);
  assert.deepEqual(calls, ['POST /pullzone/42/purgeCache']);
});

/** The live front page, last modified at `lastModified` each time it is asked. */
function frontPage(...lastModified) {
  const asked = [];
  const fetchFn = async (url, opts) => {
    asked.push({ url, cache: opts?.cache });
    const value = lastModified[Math.min(asked.length - 1, lastModified.length - 1)];
    return { status: 200, headers: { get: (h) => (h.toLowerCase() === 'last-modified' ? value : null) } };
  };
  return { fetchFn, asked };
}

test('the live front page passes once it is the page this build uploaded', async () => {
  const since = new Date('2026-12-03T16:53:54Z');
  const { fetchFn, asked } = frontPage('Fri, 27 Nov 2026 10:21:37 GMT', 'Thu, 03 Dec 2026 16:54:38 GMT');
  await checkFrontPageFresh(fetchFn, 'https://example.org', since, { attempts: 3, waitMs: 0 });
  assert.equal(asked.length, 2, 'a stale answer is asked again while the purge reaches the edge');
  assert.equal(asked[0].url, 'https://example.org/');
});

test('a front page still from before the build fails, saying when it is from', async () => {
  const since = new Date('2026-12-03T16:53:54Z');
  const { fetchFn } = frontPage('Fri, 27 Nov 2026 10:21:37 GMT');
  await assert.rejects(
    () => checkFrontPageFresh(fetchFn, 'https://example.org', since, { attempts: 2, waitMs: 0 }),
    /front page .*27 Nov 2026.*before this build/,
  );
});
