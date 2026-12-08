import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import commands from '../util/executable.cjs';
import { readJson, writeJsonAtomic } from '../util/state.js';
import { contextDirFor } from '../context/node-file.js';
import { claudeGlobalTargets, installClaudeGlobal } from './claude-global.js';
import { hookTargets, installCodexHooks } from './codex-hooks.js';
import { devinHookTargets, installDevinHooks } from './devin-hooks.js';
import { antigravitySkillTargets } from './antigravity.js';
import { skillTemplate } from '../claude/skill-template.js';
import { planOwned, readJsonObject } from './config-write.js';
import { GRAFT_MARKERS } from './sections.js';

function versionOf(host) {
    try {
        let command = commands.executable(host);
        const args = ['--version'];
        // An npm Windows launcher needs a shell. Use its installed JS entry
        // directly, without handing any paths or config contents to a shell.
        if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
            const entries = { codex: '@openai/codex/bin/codex.js', claude: '@anthropic-ai/claude-code/cli.js' };
            if (!entries[host]) return { error: 'Unsupported version launcher: ' + command };
            args.unshift(join(dirname(command), 'node_modules', entries[host]));
            command = process.execPath;
        }
        const run = spawnSync(command, args, { cwd: dirname(process.execPath), windowsHide: true,
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 65536 });
        if (run.error) throw run.error;
        const version = (run.stdout + '\n' + run.stderr).match(/\b(?:v)?(\d+\.\d+(?:\.\d+)+(?:[-+][\w.+-]+)?)/i)?.[1];
        if (run.status === 0 && version) return { version };
        return { error: run.status === 0 ? 'Unrecognized --version output' : '--version exited ' + (run.status ?? run.signal) };
    } catch (error) {
        return error.code === 'ENOENT' ? {} : { error: error.code || error.message };
    }
}

function checkWiring(host, home, root) {
    let plan;
    if (host === 'agy') {
        const [skill] = antigravitySkillTargets(home);
        plan = [planOwned(skill.id, skill.path, skillTemplate())];
        const path = join(root, 'AGENTS.md');
        const instructions = existsSync(path) ? readFileSync(path, 'utf8') : '';
        const start = instructions.indexOf(GRAFT_MARKERS.start);
        if (start < 0 || !instructions.includes(GRAFT_MARKERS.end, start + GRAFT_MARKERS.start.length))
            plan.push({ path, id: 'project Grafly instructions', action: 'created' });
    } else if (host === 'claude') {
        const configDir = home === homedir() ? process.env.CLAUDE_CONFIG_DIR : undefined;
        plan = installClaudeGlobal(home, { apply: false, configDir });
        const path = join(configDir || join(home, '.claude'), 'settings.json');
        if (readJsonObject(path)?.root?.disableAllHooks === true)
            return ['Hooks disabled in ' + path, ...issuesFor(plan)];
    } else {
        plan = host === 'codex' ? installCodexHooks(home, { apply: false }) : installDevinHooks(home, { apply: false });
    }
    return plan.length ? issuesFor(plan) : ['Host configuration directory missing'];
}
function issuesFor(plan) {
    const reason = { created: 'missing', updated: 'differs from installer', 'skipped-unparseable': 'unreadable or invalid' };
    return plan.filter(p => p.action !== 'unchanged').map(p => `${p.id} ${reason[p.action] || p.action} (${p.path})`);
}

function hasInstalledWiring(host, home) {
    const targets = host === 'claude' ? claudeGlobalTargets(home, home === homedir() ? process.env.CLAUDE_CONFIG_DIR : undefined) :
        host === 'codex' ? hookTargets(home) : host === 'devin' ? devinHookTargets(home) : antigravitySkillTargets(home);
    return targets.some(t => (t.kind === 'skill' || t.id.endsWith('shim')) && existsSync(t.path));
}

export function hostDoctor(root, { home = homedir(), readOnly = false, probe = versionOf, contextDir } = {}) {
    const path = join(contextDirFor(root, contextDir), '.cache', 'doctor-hosts.json');
    const previous = readJson(path) ?? {};
    const versions = { ...previous };
    const hosts = ['claude', 'codex', 'devin', 'agy'].map(host => {
        const { version, error } = probe(host);
        const prior = previous[host];
        const issues = error ? ['Version probe: ' + error] : [];
        if (version) versions[host] = version;
        try {
            if (version || error || prior || hasInstalledWiring(host, home)) {
                if (!version && !error) issues.push('CLI missing from PATH');
                issues.push(...checkWiring(host, home, root));
            }
        } catch (e) { issues.push('Cannot inspect wiring: ' + e.message); }
        return { host, version: version ?? null, previous: prior ?? null,
            changed: !!(prior && version && prior !== version), issues };
    });
    if (!readOnly && hosts.some(h => h.version && h.version !== h.previous))
        writeJsonAtomic(path, versions);
    return { path, hosts, ok: hosts.every(h => !h.issues.length) };
}
