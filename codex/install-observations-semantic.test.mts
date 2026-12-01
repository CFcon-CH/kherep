// Issue #1020: both earlier observation server tables (one tool and two tools,
// each with the five earlier env_vars) and the ba8cf9b9 broker bytes upgrade in
// place; a foreign table still refuses; rollback restores the exact prior state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { install } from './install.mts';
import { installObservationPublisher, checkObservationPublisher } from './install-observations.mts';
import { workingTreeReader } from './lib/model-selection-git.mts';
import { fixtureModelOptions, legacyModelHome } from './lib/model-policy.fixture.mts';
import { OBSERVATION_ENV_VARS, OBSERVATION_TOOLS, PREDECESSOR_OBSERVATION_ENV_VARS, PREDECESSOR_OBSERVATION_TOOLS,
    renderObservationPublisher } from './lib/observation-projection.mts';
const REPO = path.resolve(import.meta.dirname, '..');
const BASE = 'ba8cf9b9f40bb0c8ff9c5cd636d085db416d17e4';
const transportBase = '9db06bb4e5da766a598bd8defda994c47f55301b';
const release = '6546ad68b1c0383a21f23de915a44268f04aebf3';
const terra = JSON.parse(fs.readFileSync(path.join(REPO, 'codex/parity/observation-terra-predecessor.json'), 'utf8')) as { revision: string; sha256: Record<string, string> };
const old = JSON.parse(fs.readFileSync(path.join(REPO, 'codex/parity/observation-semantic-backend-predecessor.json'), 'utf8')) as Record<string, string>;
const source = (relative: string) => fs.readFileSync(path.join(REPO, relative), 'utf8');
function snapshot(root: string) {
    const rows: Record<string, string> = {};
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'backups') continue;
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else rows[path.relative(root, file)] = fs.readFileSync(file).toString('base64');
        }
    };
    walk(root);
    return rows;
}
function fixture(t: { after(fn: () => void): void }, tools: readonly string[], earlier = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observation-semantic-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home'), workspace = path.join(root, 'workspace');
    fs.mkdirSync(home);
    const registry = path.join(root, 'synthetic-registry.json');
    fs.writeFileSync(registry, '{"mcpServers":{}}', { mode: 0o600 });
    const modelSource = workingTreeReader(REPO);
    const modelSelectionGit = { head: () => release, at: () => modelSource, workingTree: () => modelSource, assertClean() {} };
    install({ ...fixtureModelOptions(), modelSelectionGit, codexHome: home, workspace, claudeRegistryFile: registry, claudeConfigDir: path.join(root, 'empty-claude'),
        nodePath: process.execPath, skipPluginRegistration: true, resolveRegistryRuntime: () => ({}), log: () => {}, controlPlaneOutbox: path.join(root, 'outbox') });
    legacyModelHome(home);
    // The ba8cf9b9 broker bytes of every closure file this change touches; files new in #1020 did not exist then.
    if (earlier) for (const [relative, bytes] of Object.entries(old)) fs.writeFileSync(path.join(workspace, 'tools', path.basename(relative)), bytes);
    const config = path.join(home, 'config.toml'), entry = { entry: path.join(workspace, 'tools', 'observation-stdio.mts'), home };
    const text = fs.readFileSync(config, 'utf8'), current = renderObservationPublisher(entry, process.execPath);
    assert.equal(text.split(current).length, 2);
    if (earlier) fs.writeFileSync(config, text.replace(current, renderObservationPublisher(entry, process.execPath, tools, PREDECESSOR_OBSERVATION_ENV_VARS)));
    return { root, home, workspace, config };
}
test('the env_vars change adds exactly the semantic backend variables', () => {
    assert.deepEqual(PREDECESSOR_OBSERVATION_ENV_VARS, ['KHEREP_ATL_CRED_FILE_CODEX', 'KHEREP_ATL_SITE', 'KHEREP_PROFILE', 'KHEREP_TWG_BIN', 'NODE_EXTRA_CA_CERTS']);
    assert.deepEqual(OBSERVATION_ENV_VARS, [...PREDECESSOR_OBSERVATION_ENV_VARS, 'KHEREP_SEMANTIC_BACKEND', 'KHEREP_CODEX_BIN']);
    const entry = { entry: 'e', home: 'h' };
    assert.ok(renderObservationPublisher(entry, 'n', OBSERVATION_TOOLS, PREDECESSOR_OBSERVATION_ENV_VARS)
        .endsWith('env_vars = ["KHEREP_ATL_CRED_FILE_CODEX", "KHEREP_ATL_SITE", "KHEREP_PROFILE", "KHEREP_TWG_BIN", "NODE_EXTRA_CA_CERTS"]'),
    'the predecessor rendering keeps the exact ba8cf9b9 literal');
});
test('the predecessor holds exactly the changed closure files with bytes that differ from the source', () => {
    for (const [relative, bytes] of Object.entries(old)) {
        assert.match(relative, /^modules\/atl-jira-brokers\/[a-z-]+\.mts$/);
        assert.notEqual(bytes, source(relative), relative);
    }
});
for (const [label, tools] of [['two-tool (ba8cf9b9)', OBSERVATION_TOOLS], ['one-tool', PREDECESSOR_OBSERVATION_TOOLS]] as const) {
    test(`the ${label} table with the earlier env_vars upgrades in place, idempotently`, t => {
        const f = fixture(t, tools);
        assert.equal(checkObservationPublisher({ codexHome: f.home, workspace: f.workspace }).predecessorRecognized, true);
        installObservationPublisher({ codexHome: f.home, workspace: f.workspace });
        const config = fs.readFileSync(f.config, 'utf8');
        const entry = { entry: path.join(f.workspace, 'tools', 'observation-stdio.mts'), home: f.home };
        assert.equal(config.split(renderObservationPublisher(entry, process.execPath)).length, 2);
        assert.ok(config.includes('"KHEREP_SEMANTIC_BACKEND", "KHEREP_CODEX_BIN"]'));
        for (const relative of Object.keys(old)) assert.equal(fs.readFileSync(path.join(f.workspace, 'tools', path.basename(relative)), 'utf8'), source(relative));
        const after = snapshot(f.root);
        installObservationPublisher({ codexHome: f.home, workspace: f.workspace });
        assert.deepEqual(snapshot(f.root), after);
    });
    test(`rollback from the ${label} table restores the exact previous table and files`, t => {
        const f = fixture(t, tools), before = snapshot(f.root);
        assert.throws(() => installObservationPublisher({ codexHome: f.home, workspace: f.workspace, afterWrite: () => {
            throw new Error('synthetic rollback after the first write');
        } }), /rolled-back/);
        assert.deepEqual(snapshot(f.root), before);
    });
}
// The ba8cf9b9 state is installed live, so that upgrade path must be complete:
// every closure file of ba8cf9b9 that changed since must carry its exact bytes.
const git = (...args: string[]) => execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
const hasTransportBase = (() => { try { git('cat-file', '-e', transportBase + '^{commit}'); return true; } catch { return false; } })();
const hasGit = (() => { try { git('cat-file', '-e', `${BASE}^{commit}`); return true; } catch { return false; } })();
test('the ba8cf9b9 predecessor is byte-exact and covers every closure file changed since', { skip: !hasGit && 'no git history' }, () => {
    const closure = new Set<string>(), queue = ['observation-stdio.mts'];
    while (queue.length) {
        const name = queue.shift()!;
        if (closure.has(name)) continue;
        closure.add(name);
        for (const [, spec] of git('show', `${BASE}:modules/atl-jira-brokers/${name}`).matchAll(/(?:from\s*|import\s*)['"]\.\/([^'"]+\.mts)['"]/g)) queue.push(spec);
    }
    const changed = new Set(git('diff', '--name-only', BASE, 'HEAD').split('\n').filter(Boolean));
    const expected = [...closure].map(name => `modules/atl-jira-brokers/${name}`).filter(relative => changed.has(relative)).sort();
    assert.deepEqual(Object.keys(old).sort(), expected);
    for (const [relative, bytes] of Object.entries(old)) assert.equal(bytes, git('show', `${BASE}:${relative}`), relative);
});
test('a foreign table still refuses before writes', t => {
    const f = fixture(t, OBSERVATION_TOOLS);
    fs.writeFileSync(f.config, fs.readFileSync(f.config, 'utf8').replace('"NODE_EXTRA_CA_CERTS"]', '"NODE_EXTRA_CA_CERTS", "OTHER"]'));
    const before = snapshot(f.root);
    assert.throws(() => installObservationPublisher({ codexHome: f.home, workspace: f.workspace }), /observation-tool-table-drift/);
    assert.deepEqual(snapshot(f.root), before);
});
test('a closure file that matches neither source nor a predecessor still refuses', t => {
    const f = fixture(t, OBSERVATION_TOOLS);
    const file = path.join(f.workspace, 'tools', 'confluence-semantic.mts');
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}x`);
    assert.throws(() => installObservationPublisher({ codexHome: f.home, workspace: f.workspace }), /observation-broker-drift/);
});

test('the exact public predecessor upgrades to Terra without touching config or allowing broker drift', { skip: (!hasGit || !hasTransportBase) && 'no git history' }, t => {
    assert.equal(terra.revision, release);
    const f = fixture(t, OBSERVATION_TOOLS, false);
    const beforeConfig = fs.readFileSync(f.config);
    const closure = new Set<string>(), queue = ['observation-stdio.mts'];
    const rows: Record<string, string> = {};
    while (queue.length) {
        const name = queue.shift()!;
        if (closure.has(name)) continue;
        closure.add(name);
        const key = 'modules/atl-jira-brokers/' + name;
        const before = git('show', release + ':' + key);
        for (const [, spec] of before.matchAll(/(?:from\s*|import\s*)['"]\.\/([^'"]+\.mts)['"]/g)) queue.push(spec);
        if (before === git('show', transportBase + ':' + key)) continue;
        rows[key] = createHash('sha256').update(before).digest('hex');
        fs.writeFileSync(path.join(f.workspace, 'tools', name), before);
    }
    assert.deepEqual(terra.sha256, rows);
    installObservationPublisher({ codexHome: f.home, workspace: f.workspace });
    assert.deepEqual(fs.readFileSync(f.config), beforeConfig);
    for (const name of Object.keys(rows)) assert.equal(fs.readFileSync(path.join(f.workspace, 'tools', path.basename(name)), 'utf8'), source(name));
    const after = snapshot(f.root);
    installObservationPublisher({ codexHome: f.home, workspace: f.workspace });
    assert.deepEqual(snapshot(f.root), after);
});

const macBase = '7731b040834d632bff0e0505f205c33fe0f1cfcd';
const macRelease = '2b749311c820e368c2300b5cd233681a438d8376';
const hasMacBase = (() => { try { git('cat-file', '-e', macRelease + '^{commit}'); git('cat-file', '-e', `${macBase}^{commit}`); return true; } catch { return false; } })();

test('the exact Windows Terra closure upgrades to macOS with rollback and drift refusal', { skip: !hasMacBase && 'no predecessor history' }, t => {
    const f = fixture(t, OBSERVATION_TOOLS, false);
    const manifest = JSON.parse(source('codex/parity/observation-terra-macos-predecessor.json')) as { revision: string; sha256: Record<string, string> };
    assert.equal(manifest.revision, macBase);
    const oldFiles = new Set<string>();
    const queue = ['observation-stdio.mts'];
    const rows: Record<string, string> = {};
    const tools = path.join(f.workspace, 'tools');
    while (queue.length) {
        const name = queue.shift()!;
        if (oldFiles.has(name)) continue;
        oldFiles.add(name);
        const relative = 'modules/atl-jira-brokers/' + name;
        const bytes = git('show', macBase + ':' + relative);
        for (const [, spec] of bytes.matchAll(/(?:from\s*|import\s*)['"]\.\/([^'"]+\.mts)['"]/g)) queue.push(spec);
        if (bytes === git('show', macRelease + ':' + relative)) continue;
        rows[relative] = createHash('sha256').update(bytes).digest('hex');
        fs.writeFileSync(path.join(tools, name), bytes);
    }
    assert.deepEqual(manifest.sha256, rows);
    const newFiles = fs.readdirSync(tools).filter(name => name === 'confluence-codex-platform.mts' || name.startsWith('confluence-codex-macos'));
    assert.ok(newFiles.includes('confluence-codex-platform.mts') && newFiles.includes('confluence-codex-macos.mts'));
    for (const name of newFiles) fs.unlinkSync(path.join(tools, name));
    const beforeConfig = fs.readFileSync(f.config);
    const before = snapshot(f.root);
    const options = { codexHome: f.home, workspace: f.workspace };
    const edited = path.join(tools, 'confluence-semantic-model.mts');
    const predecessor = fs.readFileSync(edited);
    fs.appendFileSync(edited, '\n// foreign change\n');
    assert.throws(() => installObservationPublisher(options), /observation-broker-drift/);
    assert.deepEqual(fs.readFileSync(f.config), beforeConfig);
    fs.writeFileSync(edited, predecessor);
    assert.throws(() => installObservationPublisher({ ...options, afterWrite() {
        if (newFiles.every(name => fs.existsSync(path.join(tools, name)))) throw new Error('synthetic failure after helper closure copy');
    } }), /rolled-back/);
    assert.deepEqual(snapshot(f.root), before);
    const result = installObservationPublisher(options);
    assert.equal(result.receipt.installedHashesMatch, true);
    for (const name of newFiles) assert.equal(fs.readFileSync(path.join(tools, name), 'utf8'), source('modules/atl-jira-brokers/' + name));
    assert.deepEqual(fs.readFileSync(f.config), beforeConfig);
});

test('the exact public closure upgrades to the renamed transport with drift refusal and rollback', { skip: !hasTransportBase && 'no predecessor history' }, t => {
    const f = fixture(t, OBSERVATION_TOOLS, false);
    const directory = path.join(f.workspace, 'tools');
    const manifest = JSON.parse(source('codex/parity/observation-codex-transport-predecessor.json')) as { revision: string; sha256: Record<string, string> };
    assert.equal(manifest.revision, transportBase);
    const oldFiles = new Set<string>();
    const newFiles: string[] = [];
    const rows: Record<string, string> = {};
    const queue = ['observation-stdio.mts'];
    while (queue.length) {
        const name = queue.shift()!;
        if (oldFiles.has(name)) continue;
        oldFiles.add(name);
        const relative = 'modules/atl-jira-brokers/' + name;
        const bytes = git('show', transportBase + ':' + relative);
        for (const [, next] of bytes.matchAll(/(?:from\s*|import\s*)['"]\.\/([^'"]+\.mts)['"]/g)) queue.push(next);
        fs.writeFileSync(path.join(directory, name), bytes);
        if (name.startsWith('confluence-luna-')) {
            const newName = name.replace('confluence-luna-', 'confluence-codex-');
            newFiles.push(newName);
            fs.unlinkSync(path.join(directory, newName));
        } else if (bytes !== source(relative)) {
            rows[relative] = createHash('sha256').update(bytes).digest('hex');
        }
    }
    assert.equal(newFiles.length, 9);
    assert.deepEqual(manifest.sha256, rows);
    const options = { codexHome: f.home, workspace: f.workspace };
    const beforeConfig = fs.readFileSync(f.config);
    const before = snapshot(f.root);
    const drift = path.join(directory, 'confluence-semantic-model.mts');
    const exact = fs.readFileSync(drift);
    fs.appendFileSync(drift, '\n// synthetic drift\n');
    const drifted = snapshot(f.root);
    assert.throws(() => checkObservationPublisher(options), /observation-broker-drift/);
    assert.deepEqual(snapshot(f.root), drifted);
    fs.writeFileSync(drift, exact);
    assert.equal(checkObservationPublisher(options).predecessorRecognized, true);
    assert.throws(() => installObservationPublisher({ ...options, afterWrite() {
        if (newFiles.every(name => fs.existsSync(path.join(directory, name)))) throw new Error('synthetic failure after transport copy');
    } }), /rolled-back/);
    assert.deepEqual(snapshot(f.root), before);
    const { receipt } = installObservationPublisher(options);
    assert.equal(receipt.installedHashesMatch, true);
    assert.deepEqual(fs.readFileSync(f.config), beforeConfig);
    for (const name of newFiles) {
        const former = name.replace('confluence-codex-', 'confluence-luna-');
        assert.equal(fs.existsSync(path.join(directory, former)), false);
        assert.equal(fs.readFileSync(path.join(directory, '_deprecated', former), 'utf8'),
            git('show', transportBase + ':modules/atl-jira-brokers/' + former));
        assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), source('modules/atl-jira-brokers/' + name));
    }
    const after = snapshot(f.root);
    installObservationPublisher(options);
    assert.deepEqual(snapshot(f.root), after);
});

test('observation-only retirement rejects edited predecessors and restores a parked file on rollback', t => {
    const f = fixture(t, OBSERVATION_TOOLS, false);
    const options = { codexHome: f.home, workspace: f.workspace };
    const directory = path.join(f.workspace, 'tools');
    const oldName = 'confluence-luna-macos-native.mts';
    const oldPath = path.join(directory, oldName);
    // The exported name is the only difference in the original native source.
    const bytes = source('modules/atl-jira-brokers/confluence-codex-macos-native.mts')
        .replace('MACOS_CODEX_NATIVE', 'MACOS_LUNA_NATIVE');
    const graveyard = path.join(directory, '_deprecated');
    const oldCli = path.join(directory, 'confluence-luna-cli.mts');
    const saved = path.join(f.workspace, 'saved-tools');
    fs.renameSync(directory, saved);
    assert.equal(checkObservationPublisher(options).predecessorRecognized, true);
    fs.writeFileSync(directory, 'synthetic non-directory');
    assert.throws(() => checkObservationPublisher(options), /observation-broker-drift/);
    fs.unlinkSync(directory);
    fs.renameSync(saved, directory);
    fs.mkdirSync(oldPath);
    assert.throws(() => checkObservationPublisher(options), /observation-broker-drift/);
    fs.rmdirSync(oldPath);
    fs.writeFileSync(oldCli, 'synthetic source-only copy');
    fs.writeFileSync(oldPath, bytes + '\n// synthetic operator edit');
    const edited = snapshot(f.root);
    assert.throws(() => checkObservationPublisher(options), /observation-broker-drift/);
    assert.throws(() => installObservationPublisher(options), /observation-broker-drift/);
    assert.deepEqual(snapshot(f.root), edited);

    fs.writeFileSync(oldPath, bytes);
    fs.writeFileSync(graveyard, 'synthetic non-directory');
    assert.throws(() => checkObservationPublisher(options), /observation-broker-drift/);
    assert.equal(fs.readFileSync(graveyard, 'utf8'), 'synthetic non-directory');
    fs.unlinkSync(graveyard);
    assert.equal(checkObservationPublisher(options).predecessorRecognized, true);
    assert.throws(() => installObservationPublisher({ ...options, afterWrite() {
        if (!fs.existsSync(oldPath)) throw new Error('synthetic failure after park');
    } }), /rolled-back/);
    assert.equal(fs.readFileSync(oldPath, 'utf8'), bytes);
    assert.equal(fs.readFileSync(path.join(graveyard, oldName), 'utf8'), bytes);

    const { receipt, backupRoot } = installObservationPublisher(options);
    assert.equal(receipt.installedHashesMatch, true);
    assert.equal(fs.existsSync(oldPath), false);
    assert.equal(fs.readFileSync(path.join(backupRoot, 'workspace', 'tools', oldName), 'utf8'), bytes);
    assert.equal(fs.readFileSync(oldCli, 'utf8'), 'synthetic source-only copy');
    const installed = snapshot(f.root);
    installObservationPublisher(options);
    assert.deepEqual(snapshot(f.root), installed);
});
