// The Codex observation broker's default transport: the body bound, an empty
// body, a failed request or stream, and the Link-header rule for the spaces
// lookup. The process bindings point at a temp credential file and a reserved
// domain, and the global fetch is replaced for the test; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observationBroker } from './observation-broker.mts';

type Answer = Response | (() => Response);
// Restored to these after every test, however many transports a test made.
const REAL_FETCH = globalThis.fetch;
const REAL_ENV = Object.fromEntries(['KHEREP_ATL_SITE', 'KHEREP_ATL_CRED_FILE_CODEX', 'KHEREP_PROFILE'].map(key => [key, process.env[key]]));
function transport(t: test.TestContext, answers: { tenant?: Answer; spaces?: Answer }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-transport-'));
    const credential = path.join(home, 'synthetic-binding');
    fs.writeFileSync(credential, 'client_id: synthetic\nclient_secret: synthetic');
    const bindings = { KHEREP_ATL_SITE: 'https://synthetic.example.com', KHEREP_ATL_CRED_FILE_CODEX: credential, KHEREP_PROFILE: 'mac' };
    t.after(() => {
        globalThis.fetch = REAL_FETCH;
        for (const [key, value] of Object.entries(REAL_ENV)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
        fs.rmSync(home, { recursive: true, force: true });
    });
    Object.assign(process.env, bindings);
    const seen: { url: string; redirect?: string }[] = [];
    globalThis.fetch = async (input, init) => {
        const url = String(input);
        seen.push({ url, redirect: init?.redirect });
        const pick = (answer: Answer | undefined, fallback: unknown) => typeof answer === 'function' ? answer() : answer ?? Response.json(fallback);
        if (url === 'https://auth.atlassian.com/oauth/token') return Response.json({ access_token: 'synthetic', expires_in: 3600 });
        if (url === 'https://synthetic.example.com/_edge/tenant_info') return pick(answers.tenant, { cloudId: 'synthetic-cloud' });
        if (url.startsWith('https://api.atlassian.com/ex/confluence/synthetic-cloud/wiki/api/v2/spaces?')) return pick(answers.spaces, { results: [] });
        throw new Error(`unexpected synthetic request ${url}`);
    };
    return { seen, broker: observationBroker(home, undefined, { semantic: async () => ({ titles: [] }) }) };
}

const ROW = { id: '10', key: 'SYN', name: 'Synthetic' };
const linked = (json: unknown) => () => new Response(JSON.stringify(json), { headers: { Link: '<https://synthetic.example.com/x>; rel="alternate"' } });

test('a spaces answer with Link metadata passes with exactly one row and is refused otherwise', async t => {
    const one = transport(t, { spaces: linked({ results: [ROW] }) });
    assert.deepEqual(await one.broker.space('SYN'), ROW);
    assert.ok(one.seen.every(call => call.redirect === 'error'), 'no request follows a redirect');
    await assert.rejects(transport(t, { spaces: linked({ results: [] }) }).broker.space('SYN'), /collection-unavailable/);
    await assert.rejects(transport(t, { spaces: linked({ results: [ROW, { ...ROW, id: '11' }] }) }).broker.space('SYN'), /collection-unavailable/);
    assert.equal(await transport(t, { spaces: () => Response.json({ results: [] }) }).broker.space('SYN'), null, 'no Link header, no row');
});

test('an empty body reads as no collection', async t => {
    await assert.rejects(transport(t, { spaces: () => new Response(null) }).broker.space('SYN'), /collection-unavailable/);
});

test('a body over 4 MiB is cut off without being kept', async t => {
    const big = () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(3 * 1024 * 1024).fill(32));
        controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(32));
        controller.close();
    } }));
    await assert.rejects(transport(t, { tenant: big }).broker.space('SYN'), /broker-unavailable/);
});

test('a failed request and a failed stream surface as failures, not as data', async t => {
    await assert.rejects(transport(t, { tenant: () => { throw new TypeError('synthetic connection reset'); } }).broker.space('SYN'), /synthetic connection reset/);
    const broken = () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error('synthetic stream failure')); } }));
    await assert.rejects(transport(t, { spaces: broken }).broker.space('SYN'), /synthetic stream failure/);
});
