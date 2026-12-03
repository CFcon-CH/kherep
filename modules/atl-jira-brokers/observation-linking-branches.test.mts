// Issue #736 edges of the Codex adapter linking: malformed candidate requests,
// an authority that does not allow the search, receipt pruning and token form,
// and every fresh-read check of the backlink stitch. The synthetic space of
// observation-linking.fixture.mts; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { relatedSection, withRelated } from './confluence-neighbours.mts';
import { LinksRefused, type Finding } from './observation-policy.mts';
import { candidates, finding, fixture, PAGES, R1, TOPIC, W, type Fixture } from './observation-linking.fixture.mts';

const INVALID = { text: 'OBS-CANDIDATES: failed invalid-request', isError: true };
const UNAVAILABLE = { text: 'OBS-CANDIDATES: failed related-unavailable', isError: true };
const authorityFile = (f: Fixture) => path.join(f.home, 'kherep', 'confluence.json');

test('a request that is no object, or carries a placement that is no object, is refused before any request', async t => {
    const f = fixture(t);
    for (const input of [null, 'text', [W, TOPIC]]) assert.deepEqual(await f.broker.candidates(input), INVALID, JSON.stringify(input));
    for (const placement of [null, 'Kherep', ['Kherep']]) {
        assert.deepEqual(await f.broker.candidates({ sessionId: 'synthetic', turnId: 'turn', title: W, topic: TOPIC, placement }), INVALID);
    }
    assert.deepEqual(f.calls, []);
    const { out } = await candidates(f, { placement: { project: 'Kherep' } } as unknown as Record<string, string>);
    assert.equal(out.isError, false, 'an object placement is accepted');
});

test('an authority that does not allow publishing, or names another or no space, searches nothing', async t => {
    const f = fixture(t);
    for (const authority of [{ observationPublishingAuthorized: 'yes', spaceKey: 'SYNTHETIC', spaceId: '10' },
        { observationPublishingAuthorized: true, spaceKey: 7, spaceId: '10' }, { observationPublishingAuthorized: true, spaceKey: 'SYNTHETIC', spaceId: 'x' },
        { observationPublishingAuthorized: true, spaceKey: 'SYNTHETIC', spaceId: '11' }]) {
        fs.writeFileSync(authorityFile(f), JSON.stringify(authority));
        assert.deepEqual((await candidates(f)).out, UNAVAILABLE, JSON.stringify(authority));
    }
    fs.writeFileSync(authorityFile(f), '{not json');
    assert.deepEqual((await candidates(f)).out, UNAVAILABLE, 'an unreadable authority is a failure, never a search');
    assert.equal(fs.existsSync(f.dir), false, 'no receipt was written');
});

test('receipts older than their validity are pruned on the next search; other entries stay', async t => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.dir, 'kept-dir'), { recursive: true });
    const old = path.join(f.dir, `${'e'.repeat(64)}.json`), recent = path.join(f.dir, `${'f'.repeat(64)}.json`);
    fs.writeFileSync(old, '{}');
    fs.writeFileSync(recent, '{}');
    const past = new Date(Date.now() - 3 * 3600_000);
    fs.utimesSync(old, past, past);
    const { token } = await candidates(f);
    assert.equal(fs.existsSync(old), false);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), [`${token}.json`, `${'f'.repeat(64)}.json`, 'kept-dir'].sort());
});

test('a token that is not 64 hex characters is a missing receipt', async t => {
    const f = fixture(t);
    const bad = finding({ candidates: 'not-a-token', approved: [] }) as unknown as Finding;
    await assert.rejects(f.broker.links('SYNTHETIC', { sessionId: 'synthetic', turnId: 'turn' }, bad),
        (error: unknown) => error instanceof LinksRefused && error.codes.join() === 'receipt-missing');
});

// The stitch of page 41 as the new page: C1 (51) gets the backlink.
const linked = (id = '51') => ({ reviewed: 5, approved: [{ id, reason: R1, area: 'Kherep', title: PAGES.find(p => p.id === id)?.title ?? id }] });
async function stitch(t: test.TestContext, change?: (f: Fixture) => void) {
    const f = fixture(t);
    await f.broker.authority();
    change?.(f);
    return { f, run: f.broker.stitch('41', '10', 'SYNTHETIC', linked()) };
}

test('the stitch writes the backlink and reads it back; a page id that is not numeric or no approval writes nothing', async t => {
    const { f, run } = await stitch(t);
    await run;
    assert.match(f.pages.get('51')!.body.storage.value, /pages\/41"/);
    await assert.rejects(f.broker.stitch('x41', '10', 'SYNTHETIC', linked()), /stitch-unverified/);
    const before = f.writes().length;
    await f.broker.stitch('41', '10', 'SYNTHETIC', { reviewed: 5, approved: [] });
    assert.equal(f.writes().length, before);
});

test('a target outside the space index is refused and the stitch is unverified', async t => {
    const f = fixture(t);
    await f.broker.authority();
    await assert.rejects(f.broker.stitch('41', '10', 'SYNTHETIC', linked('77')), /stitch-unverified/);
    assert.deepEqual(f.writes(), []);
});

test('the fresh read before the write must be the current page with a usable version', async t => {
    for (const change of [{ version: { number: 1.5 } }, { version: { number: 0 } }, { status: 'archived' }]) {
        const { f, run } = await stitch(t, fx => { fx.pages.set('51', { ...fx.pages.get('51')!, ...change }); });
        await assert.rejects(run, /stitch-unverified/, JSON.stringify(change));
        assert.deepEqual(f.writes(), [], JSON.stringify(change));
    }
});

test('a Related block of over 100 pages, or one naming a page that is no longer current, is not rewritten', async t => {
    const many = Array.from({ length: 101 }, (_, i) => ({ id: String(9000 + i), title: `Synthetic far page ${i}` }));
    const crowded = await stitch(t, fx => {
        const page = fx.pages.get('51')!;
        fx.pages.set('51', { ...page, body: { storage: { value: withRelated(page.body.storage.value, relatedSection('SYNTHETIC', many)) } } });
    });
    await assert.rejects(crowded.run, /stitch-unverified/);
    const foreign = await stitch(t, fx => {
        const page = fx.pages.get('51')!;
        fx.pages.set('51', { ...page, body: { storage: { value: withRelated(page.body.storage.value, relatedSection('SYNTHETIC', [PAGES[1]])) } } });
        fx.pages.set('42', { ...fx.pages.get('42')!, status: 'archived' });
    });
    await assert.rejects(foreign.run, /stitch-unverified/);
    assert.deepEqual([...crowded.f.writes(), ...foreign.f.writes()], []);
});
