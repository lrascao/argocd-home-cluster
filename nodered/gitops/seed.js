#!/usr/bin/env node
'use strict';
// GitOps seeding for Node-RED. One file, two uses:
//
//  - Run as the `gitops-seed` initContainer (../deployment.yaml), it brings the
//    userDir on the PVC in line with git before Node-RED starts: the flows, and
//    the palette (package.json + package-lock.json -> node_modules).
//  - Required by ../bin/nr, it gives the CLI the same assembly, validation and
//    hashing, so `nr check` on a laptop and the pod cannot disagree.
//
// The rules are in ../README.md, "What happens when the pod starts". In short,
// for both the flows and the palette, with base = what git last put there:
//
//   live == git                 nothing to do
//   git  == base, live differs  keep live: edits made in the editor, not pulled yet
//   live == base, git differs   write git
//   all three differ            save live under .gitops/aside/, write git, WARN
//
// It never touches flows_cred.json, .config.*, alexa-token or cronplusdata, and
// it always exits 0: a home has to keep running, so a bad commit leaves the
// running flows alone and says so in the log and in .gitops/last-run.json.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const CONTAINER_TYPES = new Set(['tab', 'subflow']);
// Node properties that name a config node. An unresolved one is a warning
// only: a node type could use one of these names for something else.
const CONFIG_REF_KEYS = ['broker', 'bot', 'account', 'keys', 'aws', 'vrm', 'tls', 'server', 'client',
    'group', 'page', 'ui', 'theme'];
// ... except where the type uses the name for something else
const NOT_A_REF = { 'mqtt-broker': ['broker'] };
const CONFIG_FILE = /^00-/;

// ---------------------------------------------------------------- assembly

function listFlowFiles(dir) {
    // A ConfigMap mount also holds ..data and ..<timestamp> entries.
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
}

// flows/*.json (a git checkout or a ConfigMap mount) -> { files, nodes }, in
// file order. Each file is a JSON array of nodes.
function assemble(dir) {
    const files = listFlowFiles(dir).map((name) => {
        const text = fs.readFileSync(path.join(dir, name), 'utf8');
        let nodes;
        try {
            nodes = JSON.parse(text);
        } catch (e) {
            throw new Error(`${name}: not valid JSON: ${e.message}`);
        }
        if (!Array.isArray(nodes)) throw new Error(`${name}: must be a JSON array of nodes`);
        return { name, nodes };
    });
    return { files, nodes: files.flatMap((f) => f.nodes) };
}

function describe(n) {
    return `${n.id} (${n.type}${n.name ? ` "${n.name}"` : ''})`;
}

// Structural problems are errors (Node-RED would load a broken flow, or two
// nodes would fight over one id); dangling config references are warnings.
function validate(files) {
    const errors = [];
    const warnings = [];
    const ids = new Map();
    const all = [];
    for (const f of files) {
        for (const n of f.nodes) {
            if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !n.id || typeof n.type !== 'string') {
                errors.push(`${f.name}: a node without a string id and type`);
                continue;
            }
            all.push({ n, file: f.name });
            if (ids.has(n.id)) errors.push(`${f.name}: duplicate id ${n.id} (also in ${ids.get(n.id).file})`);
            else ids.set(n.id, { n, file: f.name });
        }
    }
    for (const f of files) {
        const nodes = f.nodes.filter((n) => n && typeof n.id === 'string');
        if (CONFIG_FILE.test(f.name)) {
            for (const n of nodes) {
                if (n.z || CONTAINER_TYPES.has(n.type)) {
                    errors.push(`${f.name}: ${describe(n)} belongs in a tab file, not the config file`);
                }
            }
            continue;
        }
        const containers = nodes.filter((n) => CONTAINER_TYPES.has(n.type));
        if (containers.length !== 1) {
            errors.push(`${f.name}: must hold exactly one tab or subflow, holds ${containers.length}`);
            continue;
        }
        const c = containers[0];
        for (const n of nodes) {
            if (n !== c && n.z !== c.id) {
                errors.push(`${f.name}: ${describe(n)} has z=${n.z || '(none)'}, not this file's ${c.type} ${c.id}`);
            }
        }
    }
    const isType = (id, pred) => ids.has(id) && pred(ids.get(id).n.type);
    for (const { n, file } of all) {
        if (n.z && !isType(n.z, (t) => CONTAINER_TYPES.has(t))) {
            errors.push(`${file}: ${describe(n)} is on z=${n.z}, which is not a tab or subflow`);
        }
        if (n.g && !isType(n.g, (t) => t === 'group')) {
            errors.push(`${file}: ${describe(n)} is in group ${n.g}, which does not exist`);
        }
        if (n.type.startsWith('subflow:') && !isType(n.type.slice(8), (t) => t === 'subflow')) {
            errors.push(`${file}: ${describe(n)} is an instance of a subflow that does not exist`);
        }
        if (Array.isArray(n.wires)) {
            for (const port of n.wires) {
                for (const target of port || []) {
                    if (!ids.has(target)) errors.push(`${file}: ${describe(n)} is wired to ${target}, which does not exist`);
                }
            }
        }
        if (Array.isArray(n.links)) {
            for (const target of n.links) {
                if (!ids.has(target)) warnings.push(`${file}: ${describe(n)} links to ${target}, which does not exist`);
            }
        }
        for (const k of CONFIG_REF_KEYS) {
            if ((NOT_A_REF[n.type] || []).includes(k)) continue;
            if (typeof n[k] === 'string' && n[k] && !ids.has(n[k])) {
                warnings.push(`${file}: ${describe(n)} has ${k}=${n[k]}, which is not a node`);
            }
        }
    }
    return { errors, warnings };
}

// Every environment variable the flows read: ${NAME} as a whole property,
// {{env.NAME}} in templates, env.get("NAME") in functions, and any typed input
// set to env (switch rules v/vt, change rules to/tot, inject props v/vt,
// property/propertyType, ...). Returns Map name -> [node ids].
function envRefs(nodes) {
    const refs = new Map();
    const add = (name, n) => {
        if (!refs.has(name)) refs.set(name, []);
        if (!refs.get(name).includes(n.id)) refs.get(name).push(n.id);
    };
    const walk = (v, n) => {
        if (typeof v === 'string') {
            const whole = /^\$\{(\S+)\}$/.exec(v);
            if (whole) add(whole[1], n);
            for (const m of v.matchAll(/\{\{\{?\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}?\}\}/g)) add(m[1], n);
            for (const m of v.matchAll(/env\.get\(\s*["']([A-Za-z_][A-Za-z0-9_]*)["']\s*\)/g)) add(m[1], n);
        } else if (Array.isArray(v)) {
            v.forEach((x) => walk(x, n));
        } else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v)) {
                if (x === 'env') {
                    const base = k.endsWith('Type') ? k.slice(0, -4) : k.endsWith('t') ? k.slice(0, -1) : null;
                    if (base && typeof v[base] === 'string' && v[base]) add(v[base], n);
                }
                walk(x, n);
            }
        }
    };
    for (const n of nodes) walk(n, n);
    return refs;
}

// ------------------------------------------------------------------ hashing

function canon(v) {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
        return o;
    }
    return v;
}

function sha256(s) {
    return crypto.createHash('sha256').update(s).digest('hex');
}

// Same flows, same hash: ignores key order, node order and formatting, which
// the editor and the file layout in git are both free to change.
function flowsHash(nodes) {
    const sorted = nodes.map(canon).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return sha256(JSON.stringify(sorted));
}

function parseFlows(text) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.flows)) return parsed.flows;
    throw new Error('neither an array of nodes nor { flows: [...] }');
}

function readFlowsFile(p) {
    if (!fs.existsSync(p)) return { nodes: null, hash: null };
    try {
        const nodes = parseFlows(fs.readFileSync(p, 'utf8'));
        return { nodes, hash: flowsHash(nodes) };
    } catch (e) {
        return { nodes: null, hash: 'unreadable', error: e.message };
    }
}

// package.json + package-lock.json from a directory, or null if either is missing.
function readPalette(dir) {
    const pkgPath = path.join(dir, 'package.json');
    const lockPath = path.join(dir, 'package-lock.json');
    if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) return null;
    const pkg = fs.readFileSync(pkgPath, 'utf8');
    const lock = fs.readFileSync(lockPath, 'utf8');
    let hash;
    try {
        hash = sha256(JSON.stringify([canon(JSON.parse(pkg)), canon(JSON.parse(lock))]));
    } catch (e) {
        hash = 'unreadable';
    }
    return { pkg, lock, hash };
}

// ------------------------------------------------------------------ seeding

function readText(p) {
    try {
        return fs.readFileSync(p, 'utf8').trim();
    } catch (e) {
        return null;
    }
}

function writeAtomic(p, text) {
    const tmp = `${p}.gitops-tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, p);
}

function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 20 * 60 * 1000, ...opts });
    return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}` };
}

function seedFlows(ctx) {
    const { dataDir, flowsDir, stateDir, env, log, stamp, report } = ctx;
    const r = (report.flows = {});
    const { files, nodes } = assemble(flowsDir);
    const { errors, warnings } = validate(files);
    warnings.forEach((w) => log('WARN', w));
    for (const [name, ids] of envRefs(nodes)) {
        if (env[name] === undefined) {
            log('WARN', `the flows read env ${name} (${ids.join(', ')}) and it is not set: check the nodered-env Secret`);
        }
    }
    r.git = { files: files.length, nodes: nodes.length };
    if (errors.length) {
        errors.forEach((e) => log('ERROR', e));
        log('ERROR', 'the flows in git are invalid: left the live flows alone');
        r.result = 'invalid-in-git';
        return;
    }
    const gitHash = flowsHash(nodes);
    const basePath = path.join(stateDir, 'flows.base');
    const base = readText(basePath);
    const livePath = path.join(dataDir, 'flows.json');
    const live = readFlowsFile(livePath);
    if (live.error) log('WARN', `live flows.json is unreadable (${live.error})`);
    Object.assign(r, { gitHash, base, liveHash: live.hash });

    const writeGit = () => {
        writeAtomic(livePath, `${JSON.stringify(nodes, null, 4)}\n`);
        writeAtomic(basePath, `${gitHash}\n`);
    };
    const saveAside = () => {
        const aside = path.join(stateDir, 'aside', `flows-${stamp}.json`);
        fs.copyFileSync(livePath, aside);
        r.aside = aside;
        return aside;
    };
    if (live.hash === gitHash) {
        if (base !== gitHash) writeAtomic(basePath, `${gitHash}\n`);
        r.result = 'in-sync';
        log('INFO', `flows: live already matches git (${nodes.length} nodes)`);
    } else if (live.hash === null) {
        writeGit();
        r.result = 'updated';
        log('INFO', `flows: there was no flows.json; applied git (${nodes.length} nodes)`);
    } else if (live.hash === 'unreadable') {
        const aside = saveAside();
        writeGit();
        r.result = 'replaced-live';
        log('WARN', `flows: live flows.json was unreadable; applied git, the unreadable file is saved at ${aside}`);
    } else if (base === gitHash) {
        r.result = 'kept-live';
        log('WARN', 'flows: live differs from git and git has not changed since it was last applied: '
            + 'kept the live flows (edits made in the editor, not pulled into git yet; `nr pull` does that)');
    } else if (live.hash === base) {
        writeGit();
        r.result = 'updated';
        log('INFO', `flows: applied git (${nodes.length} nodes in ${files.length} files)`);
    } else {
        const aside = saveAside();
        writeGit();
        r.result = 'replaced-live';
        if (base === null) {
            log('INFO', `flows: first run, applied git; the flows from before are saved at ${aside}`);
        } else {
            log('WARN', `flows: git changed AND live had edits that were never pulled into git; applied git, `
                + `the live flows are saved at ${aside}`);
        }
    }
}

function seedPalette(ctx) {
    const { dataDir, paletteDir, stateDir, env, log, stamp, report } = ctx;
    const r = (report.palette = {});
    const git = readPalette(paletteDir);
    if (!git || git.hash === 'unreadable') {
        r.result = 'no-palette-in-git';
        log('WARN', 'palette: no readable package.json + package-lock.json in git: left node_modules alone');
        return;
    }
    const basePath = path.join(stateDir, 'palette.base');
    const base = readText(basePath);
    const live = readPalette(dataDir);
    const nodeModules = path.join(dataDir, 'node_modules');
    const haveModules = fs.existsSync(nodeModules);
    Object.assign(r, { gitHash: git.hash, base, liveHash: live ? live.hash : null });

    if (haveModules && live && live.hash === git.hash) {
        if (base !== git.hash) writeAtomic(basePath, `${git.hash}\n`);
        r.result = 'in-sync';
        log('INFO', 'palette: live already matches git');
        return;
    }
    if (haveModules && live && base === git.hash) {
        r.result = 'kept-live';
        log('WARN', 'palette: live differs from git and git has not changed: kept it (installed from the editor, '
            + 'not pulled into git yet; `nr pull` does that)');
        return;
    }

    // Install git's palette. Keep the current one so a failed install (the WAN
    // down, a registry hiccup) can be put back exactly as it was.
    const prevDir = path.join(stateDir, 'prev-palette');
    fs.rmSync(prevDir, { recursive: true, force: true });
    fs.mkdirSync(prevDir, { recursive: true });
    if (live) {
        fs.writeFileSync(path.join(prevDir, 'package.json'), live.pkg);
        fs.writeFileSync(path.join(prevDir, 'package-lock.json'), live.lock);
        if (base !== null && live.hash !== base) {
            const aside = path.join(stateDir, 'aside', `palette-${stamp}`);
            fs.mkdirSync(aside, { recursive: true });
            fs.writeFileSync(path.join(aside, 'package.json'), live.pkg);
            fs.writeFileSync(path.join(aside, 'package-lock.json'), live.lock);
            r.aside = aside;
            log('WARN', `palette: git changed AND live had changes never pulled into git; live package files saved at ${aside}`);
        }
    }
    const tgz = path.join(stateDir, 'node_modules.prev.tgz');
    if (haveModules) {
        const t = run('tar', ['-czf', tgz, '-C', dataDir, 'node_modules']);
        if (!t.ok) {
            r.result = 'install-skipped';
            log('ERROR', `palette: could not save the current node_modules, so did not install: ${t.out.trim()}`);
            fs.rmSync(tgz, { force: true });
            return;
        }
    }
    writeAtomic(path.join(dataDir, 'package.json'), git.pkg);
    writeAtomic(path.join(dataDir, 'package-lock.json'), git.lock);
    log('INFO', 'palette: npm ci from git ...');
    const npm = run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier'], {
        cwd: dataDir,
        env: { ...env, npm_config_cache: env.npm_config_cache || '/tmp/npm-cache' },
    });
    if (npm.ok) {
        fs.mkdirSync(nodeModules, { recursive: true }); // npm skips it for a palette with no dependencies
        fs.rmSync(tgz, { force: true });
        writeAtomic(basePath, `${git.hash}\n`);
        r.result = 'installed';
        log('INFO', 'palette: installed from git');
        return;
    }
    log('ERROR', `palette: npm ci failed, putting the previous palette back:\n${npm.out.trim().split('\n').slice(-25).join('\n')}`);
    fs.rmSync(nodeModules, { recursive: true, force: true });
    if (haveModules) {
        const t = run('tar', ['-xzf', tgz, '-C', dataDir]);
        if (!t.ok) log('ERROR', `palette: restoring node_modules failed: ${t.out.trim()} (the archive is kept at ${tgz})`);
        else fs.rmSync(tgz, { force: true });
    }
    if (live) {
        writeAtomic(path.join(dataDir, 'package.json'), live.pkg);
        writeAtomic(path.join(dataDir, 'package-lock.json'), live.lock);
    }
    r.result = 'install-failed';
}

function seed(opts) {
    const dataDir = opts.dataDir;
    const stateDir = path.join(dataDir, '.gitops');
    fs.mkdirSync(path.join(stateDir, 'aside'), { recursive: true });
    const lines = [];
    const log = opts.log || ((level, msg) => {
        lines.push(`${level} ${msg}`);
        console.log(`[gitops] ${level} ${msg}`);
    });
    const report = { time: new Date().toISOString() };
    const ctx = {
        dataDir,
        stateDir,
        flowsDir: opts.flowsDir,
        paletteDir: opts.paletteDir,
        env: opts.env || process.env,
        log,
        stamp: report.time.replace(/[:.]/g, '-'),
        report,
    };
    for (const [name, step] of [['flows', seedFlows], ['palette', seedPalette]]) {
        try {
            step(ctx);
        } catch (e) {
            report[name] = { ...(report[name] || {}), result: 'error', error: e.message };
            log('ERROR', `${name}: ${e.stack || e.message}`);
        }
    }
    report.log = lines;
    try {
        writeAtomic(path.join(stateDir, 'last-run.json'), `${JSON.stringify(report, null, 2)}\n`);
    } catch (e) {
        log('ERROR', `could not write last-run.json: ${e.message}`);
    }
    return report;
}

module.exports = {
    CONTAINER_TYPES, CONFIG_FILE, assemble, validate, envRefs, canon, flowsHash, parseFlows, readPalette, seed,
};

if (require.main === module) {
    const env = process.env;
    seed({
        dataDir: env.GITOPS_DATA_DIR || '/nodered/data',
        flowsDir: env.GITOPS_FLOWS_DIR || '/gitops/flows',
        paletteDir: env.GITOPS_PALETTE_DIR || '/gitops/palette',
    });
    process.exit(0);
}
