const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { Agent } = require('node:https');
const { createBulkSupervisor } = require('../lib/pi/bulk/supervisor');

// These tests may use only injected transports, including in subprocesses.
const denySocket = () => { throw new Error('Copy fixture socket denied'); };
beforeAll(() => {
  jest.spyOn(require('node:net').Socket.prototype, 'connect').mockImplementation(denySocket);
  jest.spyOn(require('node:tls'), 'connect').mockImplementation(denySocket);
});
afterAll(() => jest.restoreAllMocks());
const ConfluenceClient = require('../lib/confluence-client');
const copy = require('../lib/pi/bulk/copy');
const { openConnection, startWindow } = require('../lib/pi/bulk/connection');
const { normalizePlanInput, sealPlan, deriveApproval } = require('../lib/pi/bulk/contract');
const { DEFAULT_LIMITS } = require('../lib/pi/write-authorization');

const input = options => normalizePlanInput({ operation: 'copy_tree', sourcePageId: '410', targetParentId: '900', ...options });
const policy = { spaces: ['ENG'], limits: DEFAULT_LIMITS };
function fixture({ family = 'v1', mode = family, cloud = family === 'v2', options, cap, split = false, apiPath, editResponse, role = 'plan', clock, signal, onPost, tls = false, startCutoffWallMs = 180 } = {}) {
  const pages = new Map();
  for (const [id, ancestors] of [['410', []], ['411', ['410']], ['412', ['410']], ['413', ['410', '412']], ['900', []]]) {
    pages.set(id, { id, type: 'page', status: 'current', title: `Page ${id}`, space: { key: 'ENG', id: '7' },
      ancestors: ancestors.map(id => ({ id, type: 'page' })), version: { number: 1 }, body: { storage: { representation: 'storage', value: '<p>é</p>' } } });
  }
  const edges = new Map([['410', ['411', '412']], ['412', ['413']]]);
  const requests = [];
  const chosenPolicy = { ...policy, limits: { ...policy.limits, ...(cap ? { maxBodyBytes: cap } : {}) } };
  let clientRef;
  const connection = openConnection({ role, clock, signal, window: role === 'apply' ? startWindow(clock ?? { wallMs: () => 100, monoMs: () => 0 }, { issuedAt: 99, expiresAt: Math.max(200, startCutoffWallMs), startCutoffWallMs }) : undefined, scopeKey: 'f'.repeat(64), policy: chosenPolicy,
    env: { CONFLUENCE_PI_WRITES: 'true', CONFLUENCE_PI_WRITE_SPACES: 'ENG', ...(cap ? { CONFLUENCE_PI_MAX_BODY_BYTES: String(cap) } : {}) },
    loadConnection: () => ({ profileName: 'fixture', readOnly: false,
      config: { domain: cloud ? 'tenant.atlassian.net' : 'wiki.test', authType: 'bearer', token: 'fixture-secret', pageApi: mode, apiPath } }),
    createClient: config => {
      const client = new ConfluenceClient(config); clientRef = client;
      if (tls) client.client.defaults.httpsAgent = new Agent({ ca: Buffer.from('inert-ca'), cert: Buffer.from('inert-cert'), key: Buffer.from('inert-key') });
      client.client.defaults.adapter = async config => {
        const body = config.data ? JSON.parse(config.data) : undefined;
        requests.push({ method: config.method, url: config.url, baseURL: config.baseURL, params: config.params, data: body, timeout: config.timeout, maxRedirects: config.maxRedirects, confluenceNoRetry: config.confluenceNoRetry });
        const path = new URL(client.client.getUri(config)).pathname;
        if (config.method === 'post' && role === 'apply' && onPost) return onPost({ config, body, path, pages, requests, edges });
        if (config.method !== 'get') throw new Error('WRITE FORBIDDEN');
        let data; let status = 200; const headers = {};
        const match = path.match(/\/(?:content|pages)\/(\d+)(?:\/(child\/page|children|ancestors))?$/);
        if (path.endsWith('/spaces/7')) data = { id: '7', key: 'ENG' };
        else if (match) {
          const [, id, kind] = match; const raw = pages.get(id);
          if (!raw) status = 404;
          else if (family === 'v2' && path.includes('/content/')) status = 410;
          else if (kind === 'ancestors') data = { results: raw.ancestors, _links: {} };
          else if (kind) {
            const ids = edges.get(id) ?? []; const start = Number(config.params?.start ?? config.params?.cursor ?? 0);
            const included = split ? ids.slice(start, start + (typeof split === 'number' ? split : 1)) : ids;
            const next = split && start + included.length < ids.length ? `${path}?${family === 'v1' ? 'start' : 'cursor'}=${start + included.length}&limit=100${family === 'v2' ? '&sort=child-position' : ''}` : undefined;
            data = { results: included.map(id => {
              const raw = pages.get(id);
              return family === 'v2' ? { id: raw?.id, title: raw?.title, status: raw?.status, spaceId: raw?.space?.id } : { ...raw };
            }), _links: { ...(next ? { next } : {}) },
            ...(family === 'v1' ? { start, size: included.length, limit: 100 } : {}) };
          } else if (path.includes('/pages/')) {
            const { space, ancestors, type, ...rest } = raw;
            data = { ...rest, spaceId: space.id, parentId: ancestors.at(-1)?.id ?? null, parentType: ancestors.length ? 'page' : null };
            expect(type).toBe('page');
          } else data = raw;
        } else throw new Error(`Unexpected fixture route ${path}`);
        const response = { status, data: data === undefined ? undefined : JSON.parse(JSON.stringify(data)), headers, config };
        editResponse?.(response, { path, config, pages, edges });
        if (response.status !== 200) throw Object.assign(new Error('untrusted transport text'), { response });
        return response;
      };
      return client;
    } });
  return { connection, pages, edges, requests, client: () => clientRef, normalized: input(options), policy: chosenPolicy };
}
async function planned(f) { return copy.plan(f.normalized, await f.connection); }
async function checked(f, draft) { return copy.recheck({ normalized: f.normalized, draft }, { rows: draft.rows }, await f.connection); }

test.each(['v1', 'v2'])('denied %s copy reads neither storage nor hierarchy for either endpoint', async family => {
  const f = fixture({ family, editResponse: (response, { path }) => {
    if (path.endsWith('/900') && family === 'v2') response.data.spaceId = '8';
    if (path.endsWith('/900') && family === 'v1') response.data.space.key = 'ALT';
  } });
  await expect(planned(f)).rejects.toThrow();
  expect(f.requests.filter(r => r.params?.['body-format'] || /(?:body\.storage|ancestors)/.test(r.params?.expand ?? '')
    || /\/(?:children|child\/page|ancestors)$/.test(r.url))).toEqual([]);
});

test('a v2 endpoint with contradictory nested space evidence never admits a body or hierarchy read', async () => {
  const f = fixture({ family: 'v2', editResponse: (response, { path }) => {
    if (path.endsWith('/900')) response.data.space = { id: '8', key: 'ALT' };
  } });
  await expect(planned(f)).rejects.toThrow();
  expect(f.requests.filter(r => r.params?.['body-format'] || /\/(?:children|ancestors)$/.test(r.url))).toEqual([]);
});

test.each(['v1', 'v2'])('apply role refuses %s root probes before any transport', async family => {
  const f = fixture({ family, role: 'apply' });
  await expect((await f.connection).read({ kind: 'copyRoot', pageId: '410' })).rejects.toThrow('ADAPTER_REFUSED');
  expect(f.requests).toEqual([]);
});

test.each(['custom', 'joined'])('canonical %s newTitle cannot contain config credentials', async kind => {
  const f = fixture({ options: kind === 'custom' ? { title: 'fixture-secret' } : { copySuffix: 'secret' } });
  if (kind === 'joined') f.pages.get('410').title = 'fixture-';
  await expect(planned(f)).rejects.toThrow('ADAPTER_REFUSED');
});

test.each(['v1', 'v2'].flatMap(family => ['child partial', 'destination partial', 'child links string', 'child links array', 'full terminal', 'ancestor links string', 'ancestor mixed Link'].map(issue => [family, issue])))('%s refuses incomplete %s evidence', async (family, issue) => {
  const f = fixture({ family, editResponse: (r, { path }) => {
    const child = /\/410\/(child\/page|children)$/.test(path);
    const destination = path.endsWith(`/${family === 'v1' ? 'content' : 'pages'}/900`);
    const ancestors = family === 'v1' ? destination : path.endsWith('/900/ancestors');
    if ((issue === 'child partial' && child) || (issue === 'destination partial' && ancestors)) r.headers['cOnTeNt-RaNgE'] = 'items 0-1/10';
    if (issue === 'child links string' && child) r.data._links = 'truncated';
    if (issue === 'child links array' && child) r.data._links = [];
    if (issue === 'ancestor links string' && ancestors) r.data._links = 'truncated';
    if (issue === 'ancestor mixed Link' && ancestors) r.headers.LiNk = `<${path}?cursor=more>; rel="next"`;
    if (issue === 'full terminal' && child) {
      const sample = r.data.results[0];
      r.data.results = Array.from({ length: 100 }, (_, n) => ({ ...sample, id: String(2000 + n) }));
      if (family === 'v1') r.data.size = 100;
    }
  } });
  await expect(planned(f)).rejects.toThrow();
  if (issue === 'full terminal') expect(f.requests.some(r => /\/2000(?:\/|$)/.test(r.url))).toBe(false);
});

test.each(['v1', 'v2'].flatMap(family => ['Next', 'nExT'].map(relation => [family, relation])))('%s mixed-case %s relation preserves short header-only pagination', async (family, relation) => {
  const f = fixture({ family, split: true, editResponse: (r, { path }) => {
    if (/\/(child\/page|children)$/.test(path) && r.data._links.next) {
      r.headers.LiNk = `<${r.data._links.next}>; rel="${relation}"`; delete r.data._links.next;
    }
  } });
  expect((await planned(f)).rows.map(r => r.id)).toEqual(['410', '411', '412', '413']);
});

test('glob literals retain Unicode /iu equivalence without equating dotless ı and ASCII i', async () => {
  const f = fixture({ options: { exclude: 'i,kelvin K,long ſ,σ' } });
  f.pages.get('411').title = 'ı'; f.pages.get('412').title = 'I';
  for (const [id, title] of [['414', 'kelvin k'], ['415', 'long s'], ['416', 'ς']]) {
    f.pages.set(id, { ...JSON.parse(JSON.stringify(f.pages.get('411'))), id, title });
  }
  f.edges.set('410', ['411', '412', '414', '415', '416']);
  expect((await planned(f)).rows.map(r => r.id)).toEqual(['410', '411']);
});

test.each(['v1', 'v2'])('%s case-insensitive Link preserves valid child pagination', async family => {
  const f = fixture({ family, split: true, editResponse: (r, { path }) => {
    if (/\/(child\/page|children)$/.test(path) && r.data._links.next) {
      r.headers.LiNk = `<${r.data._links.next}>; rel="next"`; delete r.data._links.next;
    }
  } });
  expect((await planned(f)).rows.map(r => r.id)).toEqual(['410', '411', '412', '413']);
});

test.each(['v1', 'v2'])('%s shared ancestry must give each identity one consistent parent', async family => {
  const f = fixture({ family, options: { maxDepth: 1 } }); f.edges.clear();
  f.pages.get('410').ancestors = [{ id: '800', type: 'page' }, { id: '810', type: 'page' }];
  f.pages.get('900').ancestors = [{ id: '820', type: 'page' }, { id: '810', type: 'page' }];
  await expect(planned(f)).rejects.toThrow('UNSUPPORTED_COPY_SCOPE');
});

test.each(['v1', 'v2'])('%s copy to a consistent source ancestor remains supported', async family => {
  const f = fixture({ family }); f.edges.clear();
  f.pages.get('410').ancestors = [{ id: '800', type: 'page' }, { id: '900', type: 'page' }];
  f.pages.get('900').ancestors = [{ id: '800', type: 'page' }];
  const draft = await planned(f);
  expect(draft.rows[0].ancestorIds).toEqual(['800', '900']);
  await expect(checked(f, draft)).resolves.toEqual({ family });
});

test('Unicode case-insensitive glob wildcards are code-point bounded and literal punctuation stays literal', async () => {
  const f = fixture({ options: { exclude: 'pÄge ?,*KELVIN*,literal[?]' } });
  f.pages.get('411').title = 'Päge 😀'; f.pages.get('412').title = 'Kelvin';
  f.pages.set('414', { ...JSON.parse(JSON.stringify(f.pages.get('411'))), id: '414', title: 'literal[x]' });
  f.pages.set('415', { ...JSON.parse(JSON.stringify(f.pages.get('411'))), id: '415', title: 'literalxa' });
  f.edges.set('410', ['411', '412', '414', '415']);
  expect((await planned(f)).rows.map(r => r.id)).toEqual(['410', '415']);
});

test('high-star exclusion finishes within a fixed process budget rather than regex backtracking', () => {
  const script = `
    const copy = require('./lib/pi/bulk/copy');
    const page = id => ({id,type:'page',status:'current',title:id,space:{key:'ENG'},ancestors:[],version:{number:1},body:{storage:{representation:'storage',value:''}}});
    const connection = { scopeFor: () => ({family:'v1',spaces:[{key:'ENG'}]}),
      guardCopyDraft: x => x,
      read: async spec => ({family:'v1',deploymentKey:'fixture',bodyLimit:10,
        collectionUrl:'https://fixture/rest/api/content/410/child/page',link:null,
        data: spec.kind === 'copyChildren' ? {results:[{id:'411',title:'a'.repeat(200)+'!'}],start:0,size:1,limit:100,_links:{}} : page(spec.pageId)}) };
    copy.plan({operation:'copy_tree',sourcePageId:'410',targetParentId:'900',exclude:'*a'.repeat(35)+'b'},connection).catch(() => {});
  `;
  const result = spawnSync(process.execPath, ['-e', script], { cwd: process.cwd(), timeout: 2000, encoding: 'utf8' });
  expect(result.error).toBeUndefined(); expect(result.status).toBe(0);
});

test.each(['v1', 'v2'])('fixed canonical root-first %s rows seal and recheck without body escape', async family => {
  const f = fixture({ family, split: true }); const draft = await planned(f);
  expect(draft.rows.map(r => r.id)).toEqual(['410', '411', '412', '413']);
  expect(draft.rows.map(r => r.childIds)).toEqual([['411', '412'], [], ['413'], []]);
  expect(draft.rows.map(r => r.depth)).toEqual([0, 1, 1, 2]);
  expect(draft.rows[3].ancestorIds).toEqual(['410', '412']);
  expect(draft.rows[0].newTitle).toBe('Page 410 (Copy)');
  expect(draft.rows[0].storageSha256).toBe('5229bddeb25ca85b2dafff052ef9e9868e906e71e4b39f9a17a72b0aee7903d3');
  expect(draft.scope.family).toBe(family);
  const expectedBase = family === 'v2' ? 'https://tenant.atlassian.net/api/v2' : 'https://wiki.test/rest/api';
  expect(draft.scope.apiBase).toBe(expectedBase);
  expect(f.requests.every(r => r.baseURL === expectedBase && r.maxRedirects === 0 && r.confluenceNoRetry === true)).toBe(true);
  expect(draft.scope.spaces).toEqual([family === 'v2' ? { key: 'ENG', id: '7' } : { key: 'ENG' }]);
  const sealed = sealPlan({ planId: 'copy-fixture', issuedAt: 100, normalized: f.normalized, draft, policy: f.policy });
  expect(deriveApproval(sealed).rows).toEqual(draft.rows);
  expect(JSON.stringify(draft)).not.toContain('<p>');
  const state = await checked(f, draft);
  expect(JSON.stringify(state)).not.toContain('<p>');
  expect(f.requests.every(r => r.method === 'get')).toBe(true);
  expect(typeof copy.executeItem).toBe('function');
});

test.each(['v1', 'v2'].flatMap(family => ['body', 'version', 'title', 'ancestry', 'added', 'removed', 'order', 'destination'].map(change => [family, change])))('post-dialog %s rejects exact %s drift and never reads new work', async (family, change) => {
  const f = fixture({ family }); const draft = await planned(f); f.requests.length = 0;
  if (change === 'body') f.pages.get('411').body.storage.value += ' ';
  if (change === 'version') f.pages.get('411').version.number++;
  if (change === 'title') f.pages.get('411').title += '!';
  if (change === 'ancestry') f.pages.get('411').ancestors = [];
  if (change === 'added') {
    f.pages.set('414', { ...JSON.parse(JSON.stringify(f.pages.get('411'))), id: '414', title: 'New valid child' });
    f.edges.set('410', ['411', '412', '414']);
  }
  if (change === 'removed') f.edges.set('410', ['411']);
  if (change === 'order') f.edges.set('410', ['412', '411']);
  if (change === 'destination') f.pages.get('900').version.number++;
  await expect(checked(f, draft)).rejects.toThrow();
  expect(f.requests.some(r => /\/414(?:\/|$)/.test(r.url))).toBe(false);
  expect(draft.rows.map(r => r.id)).toEqual(['410', '411', '412', '413']);
});

test('depth bound and case-insensitive glob exclusion prune subtrees', async () => {
  const f = fixture({ options: { maxDepth: 1, exclude: '*411*' } });
  const draft = await planned(f);
  expect(draft.rows.map(r => r.id)).toEqual(['410', '412']);
  expect(draft.rows[1].childIds).toEqual([]);
  expect(f.requests.some(r => /\/412\/(?:child|children)/.test(r.url))).toBe(false);
  expect(f.requests.some(r => /\/413(?:\/|$)/.test(r.url))).toBe(false);
});

test.each(['descendant beyond depth', 'self', 'different space', 'contradictory ancestry', 'cycle', 'duplicate child', 'non-page'])('planning refuses %s scope', async issue => {
  const f = fixture({ options: { maxDepth: 1 } });
  if (issue === 'descendant beyond depth') f.pages.get('900').ancestors = [{ id: '410' }, { id: '412' }, { id: '413' }];
  if (issue === 'self') f.normalized = { ...f.normalized, targetParentId: '410' };
  if (issue === 'different space') f.pages.get('900').space.key = 'OTHER';
  if (issue === 'contradictory ancestry') f.pages.get('411').ancestors = [{ id: '412' }];
  if (issue === 'cycle') f.edges.set('410', ['410']);
  if (issue === 'duplicate child') f.edges.set('410', ['411', '411']);
  if (issue === 'non-page') f.pages.get('411').type = 'folder';
  await expect(planned(f)).rejects.toThrow();
});

test.each(['v1', 'v2'])('rejects %s incomplete and unsafe pagination', async family => {
  for (const next of ['', 'https://evil.test/content/410/child/page?start=1', '?start=oops', '?cursor=', '?cursor=1&cursor=2', '?start=0', '/wrong?cursor=x']) {
    const f = fixture({ family, editResponse: (r, { path }) => {
      if (/\/(child\/page|children)$/.test(path)) r.data._links.next = next;
    } });
    await expect(planned(f)).rejects.toThrow();
  }
});

test.each(['missing body', 'missing ancestry', 'bad status', 'bad id', 'bad version', 'oversize title', 'secret title', 'body cap', 'hard cap', 'page cap', 'collection cap'])('refuses %s without partial plan', async issue => {
  const f = fixture({ cap: issue === 'body cap' ? 8 : undefined, split: issue === 'collection cap' ? 1 : issue === 'page cap' ? 50 : false });
  if (issue === 'missing body') delete f.pages.get('410').body;
  if (issue === 'missing ancestry') delete f.pages.get('410').ancestors;
  if (issue === 'bad status') f.pages.get('410').status = 'draft';
  if (issue === 'bad id') f.pages.get('410').id = '999';
  if (issue === 'bad version') f.pages.get('410').version.number = 0;
  if (issue === 'oversize title') f.pages.get('410').title = 'é'.repeat(513);
  if (issue === 'secret title') f.pages.get('410').title = 'fixture-secret';
  if (issue === 'hard cap') f.pages.get('410').body.storage.value = 'x'.repeat(4 * 1024 * 1024 + 1);
  if (['page cap', 'collection cap'].includes(issue)) {
    const ids = Array.from({ length: issue === 'page cap' ? 100 : 21 }, (_, n) => String(1000 + n));
    for (const id of ids) f.pages.set(id, { ...structuredClone(f.pages.get('411')), id });
    f.edges.set('410', ids);
  }
  await expect(planned(f)).rejects.toThrow();
});

test.each(['v1', 'v2'])('%s context path is shared by scope, adapter base and validated header-only continuations', async family => {
  const f = fixture({ family, apiPath: '/wiki/rest/api', split: true, editResponse: (r, { path }) => {
    if (/\/(child\/page|children)$/.test(path) && r.data._links.next) {
      r.headers.link = `<${r.data._links.next}>; rel="next"`; delete r.data._links.next;
    }
  } });
  const draft = await planned(f);
  const base = family === 'v2' ? 'https://tenant.atlassian.net/wiki/api/v2' : 'https://wiki.test/wiki/rest/api';
  expect(draft.scope.apiBase).toBe(base);
  expect(f.requests.every(r => r.baseURL === base)).toBe(true);
  expect(draft.rows.map(r => r.id)).toEqual(['410', '411', '412', '413']);
});

test.each(['loop', 'empty continuation', 'conflicting header', 'malformed list', 'incomplete v1'])('refuses %s collection evidence', async issue => {
  const f = fixture({ split: true, editResponse: (r, { path, config }) => {
    if (!path.endsWith('/410/child/page')) return;
    if (issue === 'loop') r.data._links.next = `${path}?start=1`;
    if (issue === 'empty continuation') { r.data.results = []; r.data.size = 0; r.data._links.next = `${path}?start=1`; }
    if (issue === 'conflicting header') r.headers.link = `<${path}?start=2>; rel="next"`;
    if (issue === 'malformed list') delete r.data.results;
    if (issue === 'incomplete v1') r.data.start = Number(config.params.start) + 1;
  } });
  await expect(planned(f)).rejects.toThrow();
});

test('body byte cap includes destination responses and counts UTF-8, not code units', async () => {
  const atCap = fixture({ cap: 9 });
  await expect(planned(atCap)).resolves.toHaveProperty('destination.id', '900');
  const oversized = fixture({ cap: 9 }); oversized.pages.get('900').body.storage.value += ' ';
  await expect(planned(oversized)).rejects.toThrow('COPY_BODY_LIMIT');
});

test('typed copy reads refuse numeric IDs before transport', async () => {
  const f = fixture(); const connection = await f.connection;
  await expect(connection.read({ kind: 'copyRoot', pageId: 410 })).rejects.toThrow('ADAPTER_REFUSED');
  expect(f.requests).toEqual([]);
});

test('v2 ancestor Link continuation is incomplete evidence, not a terminal chain', async () => {
  const f = fixture({ family: 'v2', editResponse: (r, { path }) => {
    if (path.endsWith('/410/ancestors')) r.headers.link = '<https://tenant.atlassian.net/api/v2/pages/410/ancestors?cursor=x>; rel="next"';
  } });
  await expect(planned(f)).rejects.toThrow('UNSUPPORTED_COPY_SCOPE');
});

test.each(['v1', 'v2'])('contradictory %s child-list parent evidence is refused', async family => {
  const f = fixture({ family, editResponse: (r, { path }) => {
    if (/\/410\/(child\/page|children)$/.test(path)) r.data.results[0].parentId = '900';
  } });
  await expect(planned(f)).rejects.toThrow('UNSUPPORTED_COPY_SCOPE');
});

test('no copy read falls back to another family even on root v1 410', async () => {
  const f = fixture({ family: 'v2', mode: 'auto', cloud: true });
  await expect(planned(f)).rejects.toThrow('COPY_READ_FAILED');
  expect(f.requests.map(request => request.url)).toEqual(['/content/410']);
});

test.each(['non-cloud v2', 'explicit v1 410', 'v2 wrong parent', 'v2 wrong space', 'v2 folder ancestor', 'v2 incomplete ancestors', 'v2 capped ancestors', 'v2 missing parent'])('fails closed on %s family/evidence gap', async issue => {
  const f = fixture({ family: 'v2', cloud: issue !== 'non-cloud v2', mode: issue === 'explicit v1 410' ? 'v1' : 'v2',
    editResponse: (r, { path }) => {
      if (issue === 'v2 wrong parent' && path.endsWith('/pages/411')) r.data.parentId = '900';
      if (issue === 'v2 wrong space' && path.endsWith('/spaces/7')) r.data.id = '8';
      if (issue === 'v2 folder ancestor' && path.endsWith('/411/ancestors')) r.data.results[0].type = 'folder';
      if (issue === 'v2 incomplete ancestors' && path.endsWith('/411/ancestors')) r.data._links.next = '?cursor=x';
      if (issue === 'v2 capped ancestors' && path.endsWith('/410/ancestors')) r.data.results = Array.from({ length: 250 }, (_, i) => ({ id: String(1000 + i), type: 'page' }));
      if (issue === 'v2 missing parent' && path.endsWith('/pages/410')) delete r.data.parentId;
    } });
  await expect(planned(f)).rejects.toThrow();
});

// Real connection and operation; only the final HTTP transport is synthetic.
async function execution({ family = 'v1', response = 'full', options, editResponse, clock, signal, apiPath, tls = false, startCutoffWallMs = 180 } = {}) {
  const planner = fixture({ family, options, apiPath, tls });
  const draft = await planned(planner);
  let count = 0; let now = 0;
  const sleeps = []; const evidence = []; const intents = [];
  const itemClock = clock ?? { monoMs: () => now, wallMs: () => 100, sleep: async ms => { sleeps.push(ms); now += ms; } };
  const f = fixture({ family, options, apiPath, tls, startCutoffWallMs, role: 'apply', clock: itemClock, signal, editResponse, onPost: async ({ config, body, pages, path }) => {
    expect(path).toBe(family === 'v1' ? `${apiPath ?? '/rest/api'}/content` : apiPath === '/wiki/rest/api' ? '/wiki/api/v2/pages' : '/api/v2/pages');
    const newId = String(950 + count++);
    const parentId = family === 'v1' ? body.ancestors[0].id : body.parentId;
    const parent = pages.get(parentId);
    const raw = { id: newId, type: 'page', status: 'current', title: body.title, space: { key: 'ENG', id: '7' },
      ancestors: [...parent.ancestors, { id: parentId, type: 'page' }], version: { number: 1 },
      body: { storage: family === 'v1' ? body.body.storage : body.body } };
    pages.set(newId, raw);
    let data = family === 'v1' ? JSON.parse(JSON.stringify(raw)) : { id: newId, status: 'current', title: body.title, spaceId: '7', parentId, version: { number: 1 } };
    let status = 201;
    const mode = typeof response === 'function' ? response({ count, raw, f }) : response;
    if (mode === 'sparse') data = { id: newId };
    if (mode === 'sparse version' || mode === 'matching sparse version') {
      data = { id: newId, version: { number: 2 } };
      if (mode === 'matching sparse version') raw.version.number = 2;
    }
    if (mode === 'matching nested space') data.space = { id: '7', key: 'ENG' };
    if (mode === 'nested space') data.space = { id: '8', key: 'ENG' };
    if (mode === 'nested space sparse') data = { id: newId, space: { id: '8', key: 'ENG' } };
    if (mode === 'rejected full' || mode === 'rejected sparse') {
      throw Object.assign(new Error('rejected synthetic response'), { config, response: { status: 201, data: mode === 'rejected sparse' ? { id: newId } : data, headers: {}, config } });
    }
    if (mode === 'missing id') delete data.id;
    if (mode === 'invalid id') data.id = 950;
    if (mode === 'existing id') data.id = '410';
    if (mode === 'wrong id') data.id = '951';
    if (mode === 'wrong title') data.title = 'Not approved';
    if (mode === 'wrong type') data.type = 'blogpost';
    if (mode === 'wrong status') data.status = 'draft';
    if (mode === 'wrong space') { if (family === 'v1') data.space.key = 'OTHER'; else data.spaceId = '8'; }
    if (mode === 'wrong parent') { if (family === 'v1') data.ancestors = []; else data.parentId = '9000'; }
    if (mode === 'partial contradiction') data = { id: newId, title: 'Wrong' };
    if (mode === 'body contradiction') data.body = { storage: { representation: 'storage', value: '<p>different</p>' } };
    if (mode === 'body shape') data.body = { storage: { representation: 'view', value: '<p>é</p>' } };
    if (mode === 'malformed') data = '<untrusted>';
    if (mode === 'timeout' || mode === 'loss') throw Object.assign(new Error('private fixture'), { code: mode === 'timeout' ? 'ETIMEDOUT' : 'ECONNRESET' });
    if ([302, 410, 429].includes(mode)) status = mode;
    return { status, data, headers: mode === 'partial header' ? { 'Content-Range': 'items 0-1/2' } : mode === 'link header' ? { Link: '</pages/951>; rel="next"' } : {}, config };
  } });
  const connection = await f.connection;
  const state = await copy.recheck({ normalized: f.normalized, draft }, { rows: draft.rows }, connection, signal);
  const runItem = async (index, record = async event => evidence.push(event)) => copy.executeItem({ item: draft.rows[index], state, connection, clock: itemClock, signal,
    requestPermit: async binding => {
      intents.push({ itemKey: draft.rows[index].id, binding });
      return { v: 1, kind: 'permit', runId: 'fixture', seq: index * 2 + 2, intentSeq: index * 2 + 3, binding,
        approvalDigest: 'f'.repeat(64), itemKey: draft.rows[index].id, index, ...(index === 0 ? { startCutoffWallMs } : {}) };
    }, recordEvidence: record });
  const run = async () => { for (let i = 0; i < draft.rows.length; i++) await runItem(i); };
  f.requests.length = 0;
  return { f, draft, state, connection, runItem, run, sleeps, evidence, intents, clock: itemClock };
}
const posts = h => h.f.requests.filter(r => r.method === 'post');
async function waitForRelease(getRelease) {
  for (let n = 0; n < 100 && !getRelease(); n++) await new Promise(resolve => setImmediate(resolve));
  expect(typeof getRelease()).toBe('function');
}

test.each(['v1', 'v2'])('exact approved %s tree sends checked bytes once with confirmed parent mapping', async family => {
  const h = await execution({ family }); await h.run();
  expect(h.intents).toEqual([
    { itemKey: '410', binding: { parentId: '900' } }, { itemKey: '411', binding: { parentId: '950' } },
    { itemKey: '412', binding: { parentId: '950' } }, { itemKey: '413', binding: { parentId: '952' } },
  ]);
  expect(posts(h).map(r => r.data)).toEqual(['Page 410 (Copy)', 'Page 411', 'Page 412', 'Page 413'].map((title, n) => family === 'v1'
    ? { type: 'page', title, space: { key: 'ENG' }, ancestors: [{ id: ['900', '950', '950', '952'][n] }], body: { storage: { representation: 'storage', value: '<p>é</p>' } } }
    : { spaceId: '7', status: 'current', title, parentId: ['900', '950', '950', '952'][n], body: { representation: 'storage', value: '<p>é</p>' } }));
  expect(h.evidence).toEqual(['950', '951', '952', '953'].map(newId => ({ event: 'settled', outcome: 'created', newId, httpStatus: 201 })));
  expect(h.sleeps).toEqual([100]);
  expect(posts(h).every(r => r.baseURL === h.draft.scope.apiBase && r.maxRedirects === 0 && r.confluenceNoRetry)).toBe(true);
  expect(JSON.stringify(h.state)).not.toContain('<p>');
});

test.each(['v1', 'v2'].flatMap(family => ['body', 'version', 'edges', 'parent', 'space', 'destination', 'scope'].map(drift => [family, drift])))('%s immediately-before-create rejects %s drift without POST or live expansion', async (family, drift) => {
  const h = await execution({ family });
  if (drift === 'body') h.f.pages.get('410').body.storage.value += 'changed without version bump';
  if (drift === 'version') h.f.pages.get('410').version.number++;
  if (drift === 'edges') { h.f.edges.get('410').push('414'); h.f.pages.set('414', { ...h.f.pages.get('411'), id: '414' }); }
  if (drift === 'parent') h.f.pages.get('410').ancestors = [{ id: '999', type: 'page' }];
  if (drift === 'space') { if (family === 'v1') h.f.pages.get('410').space.key = 'OTHER'; else h.f.pages.get('410').space.id = '8'; }
  if (drift === 'destination') h.f.pages.get('900').version.number++;
  if (drift === 'scope') h.f.client().client.defaults.headers.Authorization = 'Bearer changed';
  await expect(h.run()).rejects.toThrow();
  expect(posts(h)).toEqual([]); expect(h.intents).toEqual([]);
  expect(h.f.requests.some(r => /\/414(?:\/|$)/.test(r.url))).toBe(false);
});

test.each(['v1', 'v2'].flatMap(family => ['branch', 'parent', 'destination ancestry'].map(drift => [family, drift])))('%s mid-run %s drift preserves known ID and stops all later work', async (family, drift) => {
  const h = await execution({ family }); await h.runItem(0);
  if (drift === 'branch') { h.f.edges.set('412', ['413', '414']); h.f.pages.set('414', { ...h.f.pages.get('413'), id: '414' }); await h.runItem(1); }
  if (drift === 'parent') h.f.pages.get('950').ancestors = [];
  if (drift === 'destination ancestry') h.f.pages.get('900').ancestors = [{ id: '999', type: 'page' }];
  await expect(h.runItem(drift === 'branch' ? 2 : 1)).rejects.toThrow();
  expect(posts(h)).toHaveLength(drift === 'branch' ? 2 : 1);
  expect(h.evidence[0]).toMatchObject({ outcome: 'created', newId: '950' });
  expect(h.f.requests.some(r => /\/414(?:\/|$)/.test(r.url))).toBe(false);
});

test.each(['v1', 'v2'].flatMap(family => ['missing id', 'invalid id', 'existing id', 'wrong title', 'wrong type', 'wrong status', 'wrong space', 'wrong parent', 'partial contradiction', 'body contradiction', 'body shape', 'partial header', 'link header', 'malformed', 'timeout', 'loss', 302, 410, 429].map(response => [family, response])))('%s ambiguous create %s is one POST, UNKNOWN, no further permits', async (family, response) => {
  const h = await execution({ family, response }); await expect(h.run()).rejects.toThrow();
  expect(posts(h)).toHaveLength(1); expect(h.intents).toHaveLength(1);
  expect(h.evidence).toHaveLength(1);
  expect(h.evidence[0]).toMatchObject({ event: 'settled', outcome: 'unknown' });
  const hasId = !['missing id', 'invalid id', 'existing id', 'malformed', 'timeout', 'loss'].includes(response);
  expect(h.evidence[0].newId).toBe(hasId ? '950' : undefined);
  expect(h.f.requests.some(r => r.method === 'get' && /\/(950)(?:\/|$)/.test(r.url))).toBe(false);
  await expect(h.runItem(1)).rejects.toThrow(); expect(posts(h)).toHaveLength(1);
});

test.each(['v1', 'v2'].flatMap(family => ['matching', 'wrong id', 'missing', 'wrong parent', 'wrong body', 'late'].map(proof => [family, proof])))('%s sparse response uses only exact new-ID readback: %s', async (family, proof) => {
  let now = 0;
  const h = await execution({ family, response: 'sparse', clock: { wallMs: () => 100, monoMs: () => now, sleep: async ms => { now += ms; } }, editResponse: (r, { path }) => {
    if (!path.endsWith('/950') && !path.endsWith('/950/ancestors')) return;
    if (proof === 'wrong id') r.data.id = '999';
    if (proof === 'missing') r.status = 404;
    if (proof === 'wrong parent') { if (family === 'v1') r.data.ancestors = []; else r.data.parentId = '999'; }
    if (proof === 'wrong body' && /\/(?:content|pages)\/950$/.test(path)) r.data.body.storage.value = 'different bytes';
    if (proof === 'late') now = 30001;
  } });
  if (proof === 'matching') await h.runItem(0); else await expect(h.runItem(0)).rejects.toThrow();
  expect(posts(h)).toHaveLength(1);
  expect(h.evidence[0]).toMatchObject({ outcome: proof === 'matching' ? 'created' : 'unknown', newId: '950' });
  const readback = h.f.requests.filter(r => r.method === 'get' && /\/950(?:\/|$)/.test(r.url));
  expect(readback[0].url).toMatch(/\/950$/);
  if (family === 'v1') expect(readback.map(r => r.params?.expand)).toEqual(['space,version',
    ...(['matching', 'wrong parent', 'wrong body'].includes(proof) ? ['space,version,ancestors'] : [])]);
  else expect(readback.map(r => r.url.slice(r.url.indexOf('/950')))).toEqual(proof === 'matching' ? ['/950', '/950', '/950/ancestors'] : ['/950']);
});

test('created mapping remains unavailable until evidence ACK and ACK loss forbids descendants', async () => {
  const h = await execution(); let release;
  const pending = h.runItem(0, () => new Promise(resolve => { release = resolve; }));
  pending.catch(() => {});
  await waitForRelease(() => release);
  await expect(h.runItem(1)).rejects.toThrow(); expect(posts(h)).toHaveLength(1);
  release(); await expect(pending).rejects.toThrow();
  // Concurrent/reordered entry invalidates the run even if the earlier ACK later arrives.
  await expect(h.runItem(1)).rejects.toThrow(); expect(posts(h)).toHaveLength(1);
  const lost = await execution();
  await expect(lost.runItem(0, async () => { throw new Error('ACK lost'); })).rejects.toThrow('ACK lost');
  await expect(lost.runItem(1)).rejects.toThrow(); expect(posts(lost)).toHaveLength(1);
});

test('sibling pacing is awaited, outside item budget, with no chain or final sleep', async () => {
  let now = 0; let release; const waits = [];
  const h = await execution({ options: { delayMs: 321 }, clock: { wallMs: () => 100, monoMs: () => now, sleep: ms => { waits.push(ms); return new Promise(resolve => { release = () => { now += ms; resolve(); }; }); } } });
  await h.runItem(0); await h.runItem(1); expect(waits).toEqual([]);
  const pending = h.runItem(2);
  pending.catch(() => {});
  await waitForRelease(() => release);
  expect(posts(h)).toHaveLength(2); expect(waits).toEqual([321]); release(); await pending;
  await h.runItem(3); expect(waits).toEqual([321]);
});

test('pruned branches never cause pacing', async () => {
  const h = await execution({ options: { exclude: '*411*' } }); await h.run();
  expect(posts(h)).toHaveLength(3); expect(h.sleeps).toEqual([]);
});

test.each(['abort', 'deadline', 'expiry', 'rollback', 'auth', 'base'])('copy final adapter-entry guard refuses %s after RequestGate wait', async cause => {
  let wall = 100; let now = 0; const ac = new AbortController();
  const h = await execution({ signal: ac.signal, clock: { wallMs: () => wall, monoMs: () => now, sleep: async () => {} } });
  const original = h.connection.bindCopy;
  let release;
  const connection = { ...h.connection, bindCopy(...args) {
    const send = original(...args);
    h.f.client().gate.tail = new Promise(resolve => { release = resolve; });
    return send;
  } };
  const pending = copy.executeItem({ item: h.draft.rows[0], state: h.state, connection, clock: h.clock, signal: ac.signal,
    requestPermit: async binding => ({ v: 1, kind: 'permit', runId: 'fixture', seq: 2, intentSeq: 3, binding, approvalDigest: 'f'.repeat(64), itemKey: '410', index: 0, startCutoffWallMs: 180 }),
    recordEvidence: async e => h.evidence.push(e) });
  pending.catch(() => {});
  await waitForRelease(() => release);
  if (cause === 'abort') ac.abort();
  if (cause === 'deadline') now = 30000;
  if (cause === 'expiry') wall = 180;
  if (cause === 'rollback') wall = 99;
  if (cause === 'auth') h.f.client().client.defaults.headers.Authorization = 'Bearer other';
  if (cause === 'base') h.f.client().client.defaults.baseURL = 'https://other.test';
  release(); await expect(pending).rejects.toThrow();
  expect(posts(h)).toEqual([]); expect(h.evidence[0]).toMatchObject({ event: 'not_sent' });
});

function childHarness(family, mode = 'full') {
  const children = []; const root = path.resolve(__dirname, '..');
  const normalized = input({ delayMs: 0 });
  const scopedPolicy = { ...policy, spaces: mode.startsWith('scope-') ? ['ALT', 'ENG'] : ['ENG'] };
  const { testPermission } = require('./fixtures/pi-bulk-permission.cjs');
  const options = { projectRoot: root, env: {}, permission: testPermission('copy', { family, mode }) };
  const supervisor = createBulkSupervisor({ packageRoot: root, spawn(exe, argv, opts) {
    expect(children.every(child => child.closed)).toBe(true);
    const child = spawn(exe, ['--require', require.resolve('./fixtures/pi-bulk-copy-preload.cjs'), ...argv], {
      ...opts, env: { ...opts.env, FIXTURE_FAMILY: family, FIXTURE_CASE: mode }, stdio: [...opts.stdio, 'pipe'],
    });
    const rec = { trace: '', control: '', closed: false }; children.push(rec);
    child.stdio[4].on('data', b => { rec.trace += b; });
    child.stdout.on('data', b => { rec.control += b; });
    child.once('close', () => { rec.closed = true; });
    return child;
  } });
  const planDraft = () => supervisor.plan({ ...options, normalized, policy: scopedPolicy });
  return { children, planDraft, async run() {
    const draft = await planDraft();
    const plan = sealPlan({ planId: 'copy-child', issuedAt: Date.now(), normalized, policy: scopedPolicy, draft });
    return supervisor.apply({ ...options, plan, approved: deriveApproval(plan), assertPermit() {}, startDeadlineMonoMs: performance.now() + 120000 });
  } };
}
const jsonLines = value => value.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

test.each(['v1', 'v2'].flatMap(family => ['full', 'sparse', 'wire-chunked', 'body-drift', 'mid-branch', 'loss', '429', 'missing-id', 'sparse-failure',
  ...(family === 'v2' ? ['nested-v2-ancestor-space-ok'] : [])].map(mode => [family, mode])))('real fixed %s copy workers and authoritative approved mapping: %s', async (family, mode) => {
  const h = childHarness(family, mode); const result = await h.run();
  expect(h.children).toHaveLength(2);
  expect(jsonLines(h.children[0].trace).slice(1).every(([method]) => method === 'get')).toBe(true);
  const writes = jsonLines(h.children[1].trace).filter(([method]) => method === 'post');
  const complete = ['full', 'sparse', 'wire-chunked', 'nested-v2-ancestor-space-ok'].includes(mode);
  expect(writes).toHaveLength(complete ? 4 : mode === 'body-drift' ? 0 : mode === 'mid-branch' ? 2 : 1);
  expect(result.complete).toBe(complete);
  const statuses = complete ? ['CREATED', 'CREATED', 'CREATED', 'CREATED'] : mode === 'body-drift' ? Array(4).fill('NOT ATTEMPTED')
    : mode === 'mid-branch' ? ['CREATED', 'CREATED', 'FAILED', 'NOT ATTEMPTED'] : ['UNKNOWN', 'NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED'];
  expect(result.rows.map(row => row.status)).toEqual(statuses);
  if (complete) {
    expect(writes.every(([, , , body]) => (family === 'v1' ? body.body.storage : body.body).value === '<p>checked copy bytes é</p>')).toBe(true);
    expect(result.stopCode).toBe('DONE');
    expect(result.rows.map(row => [row.pageId, row.newId, row.intendedParentId, row.verification])).toEqual([
      ['410', '950', '900', 'created'], ['411', '951', '950', 'created'], ['412', '952', '950', 'created'], ['413', '953', '952', 'created'],
    ]);
  }
  if (['429', 'sparse-failure'].includes(mode)) expect(result.rows[0]).toMatchObject({ newId: '950', intendedParentId: '900', verification: 'none' });
  expect(JSON.stringify([result, h.children.map(c => c.control)])).not.toContain('inert-copy-private-marker');
  expect(h.children.every(c => !c.control.includes('<p>'))).toBe(true);
}, 10000);

const isHierarchy = ([method, path, params]) => method === 'get'
  && (/\/(ancestors|children|child\/page)$/.test(path) || params?.expand?.includes('ancestors'));
const isStorage = ([method, , params]) => method === 'get'
  && (params?.['body-format'] === 'storage' || params?.expand?.includes('body.storage'));
const targets = ([, path], id) => new RegExp(`/${id}(?:/|$)`).test(path ?? '');

test.each(['v1', 'v2'].flatMap(family => ['under-source', 'wire-duplicate-scope', 'wire-invalid-body', 'wire-object', 'wire-encoded', 'wire-overlimit'].map(mode => [family, mode])))('%s worker refuses %s before further protected reads', async (family, mode) => {
  const h = childHarness(family, mode);
  await expect(h.planDraft()).rejects.toThrow();
  const trace = jsonLines(h.children[0].trace);
  if (mode === 'under-source') expect(trace.filter(isStorage)).toEqual([]);
  else if (mode === 'wire-invalid-body') expect(trace.filter(row => row[0] === 'get' && targets(row, '411'))).toEqual([]);
  else expect(trace.filter(row => isHierarchy(row) || isStorage(row))).toEqual([]);
  expect(jsonLines(h.children[0].control).some(frame => frame.kind === 'planned')).toBe(false);
});

test.each(['v1', 'v2'].flatMap(family => ['scope-final-destination', 'scope-final-created-parent', 'sparse-space-drift', 'wire-ambiguous-create', 'wire-empty-create'].map(mode => [family, mode])))('%s worker %s never follows unproved hierarchy or permits the next row', async (family, mode) => {
  const h = childHarness(family, mode); const result = await h.run();
  const trace = jsonLines(h.children[1].trace);
  const frames = jsonLines(h.children[1].control);
  const moved = mode === 'scope-final-destination'; const movedParent = mode === 'scope-final-created-parent';
  expect(trace.filter(row => row[0] === 'post')).toHaveLength(moved ? 0 : 1);
  expect(frames.filter(frame => frame.kind === 'intent')).toHaveLength(moved ? 0 : 1);
  expect(result.rows.map(row => row.status)).toEqual(movedParent ? ['CREATED', 'FAILED', ...Array(2).fill('NOT ATTEMPTED')]
    : [moved ? 'FAILED' : 'UNKNOWN', ...Array(3).fill('NOT ATTEMPTED')]);
  if (moved) {
    const firstStorage = trace.findIndex(isStorage);
    expect(firstStorage).toBeGreaterThan(0);
    expect(trace.slice(firstStorage).filter(row => targets(row, '900') && isHierarchy(row))).toEqual([]);
  } else {
    expect(trace.filter(row => targets(row, '950') && (isHierarchy(row) || isStorage(row)))).toEqual([]);
    if (mode.startsWith('wire-')) {
      expect(result.rows[0]).toMatchObject({ httpStatus: 201, verification: 'none' });
      expect(result.rows[0]).not.toHaveProperty('newId');
    }
    if (movedParent) {
      const afterPost = trace.slice(trace.findIndex(row => row[0] === 'post') + 1);
      expect(afterPost.some(row => row[0] === 'get' && targets(row, '950'))).toBe(true);
      expect(afterPost.filter(row => isStorage(row) || isHierarchy(row))).toEqual([]);
    }
  }
});

test.each(['nested-space-child', 'nested-space-ancestor', 'nested-child-ancestor-space', 'serialized-query-marker'])('v2 worker refuses %s before sending a follow-up', async mode => {
  const h = childHarness('v2', mode);
  await expect(h.planDraft()).rejects.toThrow();
  const trace = jsonLines(h.children[0].trace);
  expect(trace.filter(row => targets(row, '411') || row[2]?.cursor !== undefined)).toEqual([]);
});

test.each(['v1', 'v2'].flatMap(family => ['duplicate-type', 'duplicate-length', 'conflicting-framing', 'unframed', 'missing'].map(issue => [family, issue])))('%s worker rejects %s raw framing before protected reads', async (family, issue) => {
  const h = childHarness(family, `wire-raw-${issue}`);
  await expect(h.planDraft()).rejects.toThrow();
  const trace = jsonLines(h.children[0].trace);
  expect(trace.filter(row => targets(row, '900') || isHierarchy(row) || isStorage(row))).toEqual([]);
  expect(jsonLines(h.children[0].control).some(frame => frame.kind === 'planned')).toBe(false);
});

test.each([['v1', 'wire-duplicate-post-type'], ['v2', 'wire-duplicate-post-type'], ['v2', 'nested-post-ancestor-space']])('%s worker records only UNKNOWN after %s', async (family, mode) => {
  const h = childHarness(family, mode); const result = await h.run();
  const trace = jsonLines(h.children[1].trace);
  expect(trace.filter(row => row[0] === 'post')).toHaveLength(1);
  expect(trace.filter(row => row[0] === 'get' && targets(row, '950'))).toEqual([]);
  expect(jsonLines(h.children[1].control).filter(frame => frame.kind === 'intent')).toHaveLength(1);
  expect(result.rows.map(row => row.status)).toEqual(['UNKNOWN', ...Array(3).fill('NOT ATTEMPTED')]);
  expect(result.rows[0]).toMatchObject({ httpStatus: 201, verification: 'none' });
  if (mode === 'wire-duplicate-post-type') expect(result.rows[0]).not.toHaveProperty('newId');
});

// Stream-level ACK loss exercises the real default adapter selection without
// giving the adapter an out-of-band path around the worker's permit exchange.
test('copy worker cannot advance on a lost final evidence ACK', async () => {
  const { runApplyWorker } = require('../lib/pi/bulk/worker-loop');
  const h = await execution();
  const plan = sealPlan({ planId: 'copy-stream', issuedAt: 99, normalized: h.f.normalized, policy, draft: h.draft });
  const approved = deriveApproval(plan);
  const input = new PassThrough(); const output = new PassThrough(); const frames = []; let seq = 0;
  const parent = (kind, fields) => input.write(JSON.stringify({ v: 1, kind, runId: 'fixture', seq: ++seq, ...fields }) + '\n');
  output.on('data', b => {
    const frame = JSON.parse(b); frames.push(frame);
    if (frame.kind === 'hello') parent('init_apply', { plan, approvalDigest: approved.approvalDigest, startCutoffWallMs: 180 });
    if (frame.kind === 'intent') parent('permit', { approvalDigest: approved.approvalDigest, index: frame.index, itemKey: frame.itemKey, binding: frame.binding, intentSeq: frame.seq, startCutoffWallMs: 180 });
    if (frame.kind === 'evidence') input.end();
  });
  await runApplyWorker({ input, output, env: { PI_BULK_RUN_ID: 'fixture', PI_BULK_ROLE: 'apply', PI_BULK_SCOPE_KEY: 'f'.repeat(64) } },
    { clock: h.clock, openConnection: async () => h.connection });
  expect(frames.filter(f => f.kind === 'intent')).toHaveLength(1);
  expect(frames.filter(f => f.kind === 'evidence')).toHaveLength(1);
  expect(frames.some(f => f.kind === 'done')).toBe(false); expect(posts(h)).toHaveLength(1);
});

const copyPermit = () => ({ v: 1, kind: 'permit', runId: 'fixture', seq: 2, intentSeq: 3, binding: { parentId: '900' },
  approvalDigest: 'f'.repeat(64), itemKey: '410', index: 0, startCutoffWallMs: 180 });
function copyChecks(h) { return { item: h.draft.rows[0], scope: h.draft.scope, parentId: '900', storage: '<p>é</p>', deadline: 30000 }; }

test.each(['v1', 'v2'])('%s copy binding is one-shot, source-bound and separate from trash writer', async family => {
  const h = await execution({ family });
  expect(() => h.connection.bindMutation(copyPermit(), { pageId: '410', deadline: 30000 })).toThrow();
  const send = h.connection.bindCopy(copyPermit(), copyChecks(h));
  expect(await send()).toMatchObject({ sent: true, httpStatus: 201 });
  await expect(send()).rejects.toThrow();
  expect(() => h.connection.bindCopy(copyPermit(), copyChecks(h))).toThrow();
  expect(() => h.connection.bindCopy({ ...copyPermit(), seq: 4 }, copyChecks(h))).toThrow();
  expect(posts(h)).toHaveLength(1);
});

test.each(['parent', 'source', 'family', 'deployment', 'base', 'scope', 'storage', 'hash', 'title', 'limit', 'missing cutoff'])('copy binding refuses changed %s before POST', async drift => {
  const h = await execution(); const permit = copyPermit(); const checks = copyChecks(h);
  if (drift === 'parent') checks.parentId = '999';
  if (drift === 'source') checks.item = { ...checks.item, id: '411', itemKey: '411' };
  if (drift === 'family') checks.scope = { ...checks.scope, family: 'v2' };
  if (drift === 'deployment') checks.scope = { ...checks.scope, deploymentKey: 'https://other.test' };
  if (drift === 'base') checks.scope = { ...checks.scope, apiBase: 'https://wiki.test/other/rest/api' };
  if (drift === 'scope') checks.scope = { ...checks.scope, authBinding: 'a'.repeat(64) };
  if (drift === 'storage') checks.storage += ' ';
  if (drift === 'hash') checks.item = { ...checks.item, storageSha256: '0'.repeat(64) };
  if (drift === 'title') checks.item = { ...checks.item, newTitle: 'x'.repeat(1025) };
  if (drift === 'limit') checks.storage = 'x'.repeat(4 * 1024 * 1024 + 1);
  if (drift === 'missing cutoff') delete permit.startCutoffWallMs;
  try { const send = h.connection.bindCopy(permit, checks); expect(await send()).toMatchObject({ sent: false }); }
  catch (error) { expect(['ADAPTER_REFUSED', 'UNSUPPORTED_COPY_SCOPE']).toContain(error.code); }
  expect(posts(h)).toEqual([]);
});

test('checked storage bytes are sent without refetch even if source changes while awaiting permit', async () => {
  const h = await execution(); const sourceReads = [];
  const connection = { ...h.connection, read: async (...args) => { if (args[0].kind === 'copyPage' && args[0].pageId === '410') sourceReads.push('410'); return h.connection.read(...args); } };
  await copy.executeItem({ item: h.draft.rows[0], state: h.state, connection, clock: h.clock,
    requestPermit: async () => { h.f.pages.get('410').body.storage.value = 'new bytes'; return copyPermit(); }, recordEvidence: async () => {} });
  expect(sourceReads).toEqual(['410']); expect(posts(h)[0].data.body.storage.value).toBe('<p>é</p>');
});

test('binding snapshots checked request body before RequestGate and never reads mutable checks again', async () => {
  const h = await execution(); const checks = copyChecks(h); let release;
  h.f.client().gate.tail = new Promise(resolve => { release = resolve; });
  const send = h.connection.bindCopy(copyPermit(), checks); const pending = send();
  checks.storage = 'not approved'; checks.item = { ...checks.item, newTitle: 'wrong' }; checks.parentId = '999';
  release(); expect(await pending).toMatchObject({ sent: true });
  expect(posts(h)[0].data).toMatchObject({ title: 'Page 410 (Copy)', ancestors: [{ id: '900' }], body: { storage: { value: '<p>é</p>' } } });
});

test('exception after dispatch is UNKNOWN, never a no-send assertion', async () => {
  const h = await execution();
  const connection = { ...h.connection, bindCopy(...args) { const send = h.connection.bindCopy(...args); return async () => { await send(); throw new Error('lost adapter resolution'); }; } };
  await expect(copy.executeItem({ item: h.draft.rows[0], state: h.state, connection, clock: h.clock,
    requestPermit: async () => copyPermit(), recordEvidence: async e => h.evidence.push(e) })).rejects.toThrow();
  expect(posts(h)).toHaveLength(1);
  expect(h.evidence).toEqual([{ event: 'settled', outcome: 'unknown', reason: 'RESPONSE_LOST' }]);
  await expect(h.runItem(1)).rejects.toThrow();
});

test.each(['read', 'post', 'pacing'])('cancellation during %s stops all subsequent permits', async point => {
  const ac = new AbortController();
  const h = await execution({ signal: ac.signal, response: point === 'post' ? () => { ac.abort(); return 'full'; } : 'full',
    clock: { wallMs: () => 100, monoMs: () => 0, sleep: async () => { ac.abort(); } } });
  if (point === 'read') {
    const read = h.f.client().client.defaults.adapter;
    // Abort at the real request gate, before a source predicate can complete.
    expect(typeof read).toBe('function');
    h.f.client().gate.tail = Promise.resolve().then(() => ac.abort());
  }
  if (point === 'pacing') { await h.runItem(0); await h.runItem(1); }
  await expect(h.runItem(point === 'pacing' ? 2 : 0)).rejects.toThrow();
  expect(posts(h)).toHaveLength(point === 'read' ? 0 : point === 'post' ? 1 : 2);
  await expect(h.runItem(point === 'pacing' ? 3 : 1)).rejects.toThrow();
});

test.each(['v1', 'v2'].flatMap(family => ['title', 'status', 'version', 'space', 'read failure'].map(drift => [family, drift])))('%s confirmed-created parent %s drift stops before the next permit', async (family, drift) => {
  const h = await execution({ family, editResponse: (r, { path }) => {
    if (drift === 'read failure' && path.endsWith('/950')) r.status = 403;
  } });
  await h.runItem(0);
  const parent = h.f.pages.get('950');
  if (drift === 'title') parent.title += '!';
  if (drift === 'status') parent.status = 'draft';
  if (drift === 'version') parent.version.number++;
  if (drift === 'space') { if (family === 'v1') parent.space.key = 'OTHER'; else parent.space.id = '8'; }
  await expect(h.runItem(1)).rejects.toThrow();
  expect(posts(h)).toHaveLength(1); expect(h.intents).toHaveLength(1);
  expect(h.evidence[0]).toMatchObject({ outcome: 'created', newId: '950' });
});

test.each(['v1', 'v2'])('%s sparse response contradiction never triggers read-back repair', async family => {
  const h = await execution({ family, response: 'partial contradiction' });
  await expect(h.runItem(0)).rejects.toThrow();
  expect(h.evidence[0]).toMatchObject({ outcome: 'unknown', newId: '950' });
  expect(h.f.requests.filter(r => /\/950(?:\/|$)/.test(r.url))).toEqual([]);
});

test('no copy mutation capability exists in a planning connection', async () => {
  const f = fixture(); const connection = await f.connection;
  expect(connection.bindCopy).toBeUndefined();
  await expect(f.client().client.post('/content', {})).rejects.toThrow();
  expect(f.requests).toEqual([]);
});

test.each(['body', 'url', 'family base', 'redirect', 'retry'])('final copy entry guard refuses request %s substitution', async change => {
  const h = await execution();
  h.f.client().client.interceptors.request.use(config => {
    if (config.method !== 'post') return config;
    if (change === 'body') config.data = JSON.stringify({ title: 'not approved' });
    if (change === 'url') config.url = '/content/950';
    if (change === 'family base') config.baseURL = 'https://wiki.test/api/v2';
    if (change === 'redirect') config.maxRedirects = 1;
    if (change === 'retry') config.confluenceNoRetry = false;
    return config;
  });
  await expect(h.runItem(0)).rejects.toThrow();
  expect(posts(h)).toEqual([]); expect(h.evidence[0]).toMatchObject({ event: 'not_sent' });
});

test.each(['v1', 'v2'])('%s creates stay on the exact context-bound approved deployment', async family => {
  const h = await execution({ family, apiPath: '/wiki/rest/api' }); await h.run();
  const base = family === 'v1' ? 'https://wiki.test/wiki/rest/api' : 'https://tenant.atlassian.net/wiki/api/v2';
  expect(h.draft.scope.apiBase).toBe(base);
  expect(posts(h).every(r => r.baseURL === base && r.url === (family === 'v1' ? '/content' : 'https://tenant.atlassian.net/wiki/api/v2/pages'))).toBe(true);
  expect(posts(h)).toHaveLength(4);
});

// Review round 1: rejected promises must never authorize another create.
test.each(['v1', 'v2'].flatMap(family => ['rejected full', 'rejected sparse'].map(response => [family, response])))('%s %s 2xx error.response remains UNKNOWN without repair', async (family, response) => {
  const h = await execution({ family, response });
  await expect(h.run()).rejects.toThrow();
  expect(h.evidence).toEqual([{ event: 'settled', outcome: 'unknown', reason: 'UNVERIFIED', httpStatus: 201, newId: '950' }]);
  expect(posts(h)).toHaveLength(1); expect(h.intents).toHaveLength(1);
  expect(h.f.requests.filter(r => /\/950(?:\/|$)/.test(r.url))).toEqual([]);
});

test.each(['nested space', 'nested space sparse'])('v2 contradictory %s ID stays UNKNOWN without repair', async response => {
  const h = await execution({ family: 'v2', response });
  await expect(h.runItem(0)).rejects.toThrow();
  expect(h.evidence[0]).toMatchObject({ outcome: 'unknown', newId: '950' });
  expect(h.f.requests.filter(r => /\/950(?:\/|$)/.test(r.url))).toEqual([]);
});

test.each(['v1', 'v2'])('%s sparse POST version must agree with exact-ID GET', async family => {
  const h = await execution({ family, response: 'sparse version' });
  await expect(h.run()).rejects.toThrow();
  expect(h.evidence[0]).toMatchObject({ outcome: 'unknown', newId: '950' });
  expect(posts(h)).toHaveLength(1); expect(h.intents).toHaveLength(1);
});

test('v2 sparse exact-ID GET cannot contradict its nested space ID', async () => {
  const h = await execution({ family: 'v2', response: 'sparse', editResponse: (r, { path }) => {
    if (path.endsWith('/pages/950')) r.data.space = { key: 'ENG', id: '8' };
  } });
  await expect(h.runItem(0)).rejects.toThrow();
  expect(h.evidence[0]).toMatchObject({ outcome: 'unknown', newId: '950' }); expect(posts(h)).toHaveLength(1);
});

test.each(['ca replace', 'cert replace', 'key replace', 'ca mutate', 'cert mutate', 'key mutate', 'pageApi', 'forceCloud'])('held copy gate detects loaded %s drift before POST', async drift => {
  const h = await execution({ tls: true }); let release; let queued;
  h.f.client().client.interceptors.request.use(config => { if (config.method === 'post') queued = true; return config; });
  h.f.client().gate.tail = new Promise(resolve => { release = resolve; });
  const pending = h.connection.bindCopy(copyPermit(), copyChecks(h))();
  pending.catch(() => {});
  for (let n = 0; n < 100 && !queued; n++) await new Promise(resolve => setImmediate(resolve));
  expect(queued).toBe(true);
  if (drift === 'pageApi') h.f.client().pageApi = 'auto';
  else if (drift === 'forceCloud') h.f.client().forceCloud = true;
  else {
    const [field, operation] = drift.split(' '); const options = h.f.client().client.defaults.httpsAgent.options;
    if (operation === 'replace') options[field] = Buffer.from('other-loaded-bytes');
    else options[field][0] ^= 1;
  }
  release(); expect(await pending).toEqual({ sent: false, reason: 'ADAPTER_REFUSED' });
  expect(posts(h)).toEqual([]);
});

test.each(['v1', 'v2'])('%s final item scope drift records no-send before SCOPE_CHANGED stop', async family => {
  const h = await execution({ family });
  const connection = { ...h.connection, scopeFor: (...args) => ({ ...h.connection.scopeFor(...args), authBinding: 'a'.repeat(64) }) };
  await expect(copy.executeItem({ item: h.draft.rows[0], state: h.state, connection, clock: h.clock,
    requestPermit: async () => { throw new Error('must not request permit'); }, recordEvidence: async e => h.evidence.push(e) })).rejects.toMatchObject({ code: 'SCOPE_CHANGED' });
  expect(h.evidence).toEqual([{ event: 'not_sent', reason: 'ITEM_CHANGED' }]); expect(posts(h)).toEqual([]);
});

test.each(['v1', 'v2'].flatMap(family => ['rejected-full', 'rejected-sparse', 'rejected-interceptor', 'sparse-version', 'scope-global', 'scope-final-root', 'scope-final-child', 'gate-ca', 'gate-cert', 'gate-key', 'gate-pageApi', 'gate-forceCloud', ...(family === 'v2' ? ['nested-space', 'nested-space-sparse', 'nested-space-get'] : [])].map(mode => [family, mode])))('inert %s worker ledger and no next intent on review regression %s', async (family, mode) => {
  const h = childHarness(family, mode); const result = await h.run();
  const frames = jsonLines(h.children[1].control);
  const trace = jsonLines(h.children[1].trace);
  const writes = trace.filter(([method]) => method === 'post');
  const scopes = mode.startsWith('scope-'); const global = mode === 'scope-global'; const child = mode === 'scope-final-child'; const gate = mode.startsWith('gate-');
  expect(result.complete).toBe(false);
  expect(result.rows.map(row => row.status)).toEqual(global ? Array(4).fill('NOT ATTEMPTED') : child ? ['CREATED', 'FAILED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']
    : scopes || gate ? ['FAILED', 'NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED'] : ['UNKNOWN', 'NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(writes).toHaveLength(child ? 1 : scopes || gate ? 0 : 1);
  expect(frames.filter(f => f.kind === 'intent')).toHaveLength(global || (scopes && !child) ? 0 : 1);
  if (scopes) expect(result.stopCode).toBe('SCOPE_CHANGED');
  if (scopes && !global) expect(result.rows[child ? 1 : 0]).toMatchObject({ dispatch: 'not_sent', verification: 'none', reason: 'ITEM_CHANGED' });
  if (gate) {
    expect(result.rows[0]).toMatchObject({ dispatch: 'not_sent', reason: 'ADAPTER_REFUSED' });
    expect(trace.filter(([event]) => event === 'gate-drift')).toHaveLength(1);
    expect(result.noWriteStarted).toBe(true);
  }
  if (gate || (scopes && !global)) expect(frames.filter(frame => frame.kind === 'evidence').at(-1)).toMatchObject({ event: 'not_sent', reason: gate ? 'ADAPTER_REFUSED' : 'ITEM_CHANGED' });
  if (!scopes && !gate) expect(result.rows[0]).toMatchObject({ newId: '950', intendedParentId: '900', verification: 'none' });
  if (mode.startsWith('rejected-') || ['nested-space', 'nested-space-sparse'].includes(mode)) expect(trace.some(([method, path]) => method === 'get' && /\/950(?:\/|$)/.test(path))).toBe(false);
}, 10000);

test.each(['v1', 'v2'])('%s response-interceptor 2xx rejection is diagnostic only', async family => {
  const h = await execution({ family });
  h.f.client().client.interceptors.response.use(response => {
    if (response.config.method === 'post') throw Object.assign(new Error('rejected after transport success'), { config: response.config, response });
    return response;
  });
  await expect(h.run()).rejects.toThrow();
  expect(h.evidence).toEqual([{ event: 'settled', outcome: 'unknown', reason: 'UNVERIFIED', httpStatus: 201, newId: '950' }]);
  expect(h.intents).toHaveLength(1); expect(posts(h)).toHaveLength(1);
  expect(h.f.requests.filter(r => /\/950(?:\/|$)/.test(r.url))).toEqual([]);
});

test.each([['v1', 'matching sparse version'], ['v2', 'matching sparse version'], ['v2', 'matching nested space']])('%s matching %s evidence still creates the approved tree', async (family, response) => {
  const h = await execution({ family, response }); await h.run();
  expect(h.evidence.map(event => event.outcome)).toEqual(['created', 'created', 'created', 'created']);
  expect(posts(h)).toHaveLength(4);
});

// Review round 2: final effective binding validation consumes the request budget.
test.each(['v1', 'v2'].flatMap(family => [1234, 5000, 30000].map(spent => [family, spent])))('%s held-gate validation consuming %d ms refreshes dispatch budget', async (family, spent) => {
  let mono = 0; let release; let permits = 0; let bindingCalls = 0;
  const h = await execution({ family, tls: true, startCutoffWallMs: 60000,
    clock: { wallMs: () => 100, monoMs: () => mono, sleep: async () => {} } });
  const connection = { ...h.connection, bindCopy(...args) {
    const send = h.connection.bindCopy(...args);
    h.f.client().gate.tail = new Promise(resolve => { release = resolve; });
    return send;
  } };
  const pending = copy.executeItem({ item: h.draft.rows[0], state: h.state, connection, clock: h.clock,
    requestPermit: async () => { permits++; return { ...copyPermit(), startCutoffWallMs: 60000 }; }, recordEvidence: async e => h.evidence.push(e) });
  pending.catch(() => {});
  await waitForRelease(() => release);
  const auth = h.f.client().buildAuthHeaders.bind(h.f.client());
  h.f.client().buildAuthHeaders = () => {
    const headers = auth();
    if (++bindingCalls === 2) mono = spent; // Inside the final HMAC validation, not the gate wait.
    return headers;
  };
  release();
  if (spent < 5000) {
    await pending;
    expect(posts(h)).toHaveLength(1); expect(posts(h)[0].timeout).toBe(3766);
    expect(h.evidence[0]).toMatchObject({ outcome: 'created' });
  } else {
    await expect(pending).rejects.toMatchObject({ code: 'DEADLINE' });
    expect(posts(h)).toEqual([]); expect(h.evidence).toEqual([{ event: 'not_sent', reason: 'DEADLINE' }]);
    await expect(h.runItem(1)).rejects.toThrow(); expect(h.intents).toEqual([]);
  }
  expect(bindingCalls).toBe(2); expect(permits).toBe(1);
});

test.each(['v1', 'v2'].flatMap(family => ['binding-clock-request', 'binding-clock-item'].map(mode => [family, mode])))('%s inert-clock worker %s cannot dispatch or advance after binding crosses cutoff', async (family, mode) => {
  const h = childHarness(family, mode); const result = await h.run();
  const frames = jsonLines(h.children[1].control); const trace = jsonLines(h.children[1].trace);
  expect(trace.filter(([event]) => event === 'binding-validation-clock')).toEqual([['binding-validation-clock', mode === 'binding-clock-request' ? 5000 : 30000]]);
  expect(trace.filter(([method]) => method === 'post')).toEqual([]);
  expect(frames.filter(frame => frame.kind === 'intent')).toHaveLength(1);
  expect(frames.filter(frame => frame.kind === 'evidence')).toHaveLength(1);
  expect(frames.find(frame => frame.kind === 'evidence')).toMatchObject({ event: 'not_sent', reason: 'DEADLINE' });
  expect(result).toMatchObject({ complete: false, stopCode: 'DEADLINE', noWriteStarted: true });
  expect(result.rows.map(row => row.status)).toEqual(['FAILED', 'NOT ATTEMPTED', 'NOT ATTEMPTED', 'NOT ATTEMPTED']);
  expect(result.rows[0]).toMatchObject({ dispatch: 'not_sent', verification: 'none', reason: 'DEADLINE' });
}, 10000);
