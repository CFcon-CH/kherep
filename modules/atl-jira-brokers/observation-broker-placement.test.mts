// The Codex observation broker's own checks: the credential binding, the
// authority file's size and stability, the placement under the configured node,
// a page read without a body, and the identity and space bindings. A scripted
// synthetic site in an injected context; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { observationBroker } from './observation-broker.mts';
import type { ConfluenceContext } from './confluence-session.mts';

const ENV = { KHEREP_ATL_SITE: 'https://synthetic.example.com', KHEREP_ATL_CRED_FILE_CODEX: '/synthetic-credential', KHEREP_PROFILE: 'mac' };
const AUTHORITY = JSON.stringify({ observationPublishingAuthorized: true, spaceKey: 'SYN', spaceId: '10', nodes: { Kherep: '20' } });
const SHELF = { id: '20', spaceId: '10', status: 'current', title: 'Kherep' };
const CHILD = { id: '30', spaceId: '10', status: 'current', title: 'App', parentId: '20' };

function site(t: { after(fn: () => void): void }, routes: Record<string, unknown>, env: Record<string, string | undefined> = ENV) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-broker-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(home, 'kherep'));
    fs.writeFileSync(path.join(home, 'kherep', 'confluence.json'), AUTHORITY);
    const context: ConfluenceContext = { env, credEnv: 'KHEREP_ATL_CRED_FILE_CODEX', now: Date.now, session: {},
        readFile: async () => 'client_id: synthetic\nclient_secret: synthetic',
        fetch: async (url) => {
            let json: unknown;
            if (url === 'https://auth.atlassian.com/oauth/token') json = { access_token: 'synthetic', expires_in: 3600 };
            else if (url.endsWith('/_edge/tenant_info')) json = { cloudId: 'synthetic-cloud' };
            else {
                const route = url.replace('https://api.atlassian.com/ex/confluence/synthetic-cloud', '');
                if (!(route in routes)) throw new Error(`unexpected synthetic route ${route}`);
                json = routes[route];
            }
            return { status: 200, ok: true, json: async () => json, text: async () => JSON.stringify(json) };
        } };
    return { home, context, broker: observationBroker(home, context, { semantic: async () => ({ titles: [] }) }) };
}

const children = (rows: unknown[]) => ({ results: rows });

test('only the Codex credential binding may publish', t => {
    const { home, context } = site(t, {});
    assert.throws(() => observationBroker(home, { ...context, credEnv: 'KHEREP_ATL_CRED_FILE_CLAUDE' }), /broker-unavailable/);
});

test('an oversized authority file is refused; a changed one stops create and labels', async t => {
    const { home, broker } = site(t, {});
    const file = path.join(home, 'kherep', 'confluence.json');
    fs.writeFileSync(file, JSON.stringify({ padding: 'x'.repeat(32000) }));
    await assert.rejects(broker.authority(), /authority-unavailable/);
    fs.writeFileSync(file, AUTHORITY);
    assert.equal((await broker.authority()).spaceKey, 'SYN');
    fs.writeFileSync(file, AUTHORITY.replace('"SYN"', '"OTHER"'));
    const finding = { title: 'Synthetic', bodyStorage: '<p>x</p>' } as Parameters<typeof broker.create>[1];
    await assert.rejects(broker.create('10', finding, '20', '<p>x</p>'), /authority-unavailable/);
    await assert.rejects(broker.labels('100', ['type-observation']), /authority-unavailable/);
});

test('the shelf must be the current node page of the space', async t => {
    for (const shelf of [{ ...SHELF, id: '21' }, { ...SHELF, spaceId: '11' }, { ...SHELF, status: 'archived' }]) {
        const { broker } = site(t, { '/wiki/api/v2/pages/20': shelf });
        await assert.rejects(broker.parent('10', '20', 'App'), /placement-unresolved/);
    }
    assert.equal(await site(t, { '/wiki/api/v2/pages/20': SHELF }).broker.parent('10', '20', ''), '20', 'no app: the node itself');
});

test('the app page must be exactly one current child of the shelf in the space', async t => {
    const at = (rows: unknown[], child: unknown = CHILD) => site(t, { '/wiki/api/v2/pages/20': SHELF,
        '/wiki/api/v2/pages/20/children?limit=250': children(rows), '/wiki/api/v2/pages/30': child }).broker.parent('10', '20', 'App');
    for (const rows of [[], [{ id: '31', title: 'Other' }], [{ id: '30', title: 'App' }, { id: '32', title: 'App' }], [{ id: 'x30', title: 'App' }]]) {
        await assert.rejects(at(rows), /placement-unresolved/, JSON.stringify(rows));
    }
    for (const child of [{ ...CHILD, spaceId: '11' }, { ...CHILD, status: 'draft' }, { ...CHILD, parentId: '21' }]) {
        await assert.rejects(at([{ id: '30', title: 'App' }], child), /placement-unresolved/, JSON.stringify(child));
    }
    assert.equal(await at([{ id: '30', title: 'App' }]), '30');
});

test('a page read without a storage body reads as empty; its labels are listed', async t => {
    const { broker } = site(t, { '/wiki/api/v2/pages/100?body-format=storage': { id: '100', title: 'T', spaceId: '10', parentId: '20', authorId: 'a' },
        '/wiki/api/v2/pages/100/labels?limit=250': { results: [{ name: 'type-observation' }] } });
    assert.deepEqual(await broker.read('100'), { id: '100', title: 'T', spaceId: '10', parentId: '20', authorId: 'a', body: '', labels: ['type-observation'] });
});

test('identity is null when the site names no account; a space lookup needs both bindings', async t => {
    assert.equal(await site(t, { '/wiki/rest/api/user/current': {} }).broker.identity(), null);
    assert.equal(await site(t, { '/wiki/rest/api/user/current': { accountId: 'synthetic-service' } }).broker.identity(), 'synthetic-service');
    for (const env of [{ ...ENV, KHEREP_ATL_SITE: ' ' }, { ...ENV, KHEREP_ATL_CRED_FILE_CODEX: undefined }]) {
        await assert.rejects(site(t, {}, env).broker.space('SYN'), /space-lookup-bindings-missing/);
    }
});
