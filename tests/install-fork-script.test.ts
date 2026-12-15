import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';

/**
 * install-fork.sh builds this fork and hands over to the installer it built.
 * git is real, on a throwaway repository; npm is a stand-in whose build step
 * writes an installer that records how it was run. Nothing uses the network.
 */
const script = join(import.meta.dir, '..', 'install-fork.sh');
let root: string;

const at = (...parts: string[]) => join(root, ...parts);
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));
function write(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const settingsPath = () => at('data', 'settings.json');
const marketplacesPath = () => at('claude', 'plugins', 'known_marketplaces.json');
const markInstalled = () => write(at('claude', 'plugins', 'marketplaces', 'thedotmack', 'plugin', '.claude-plugin', 'plugin.json'), '{}');

function run(args: string[] = [], env: Record<string, string> = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE_MEM_')));
  // Piped in, as `curl … | bash` runs it.
  const child = Bun.spawnSync(['bash', '-s', '--', ...args], {
    stdin: readFileSync(script),
    env: {
      ...inherited,
      PATH: `${at('bin')}${delimiter}${process.env.PATH}`,
      HOME: at('home'), TMPDIR: at('tmp'),
      CLAUDE_CONFIG_DIR: at('claude'), CLAUDE_MEM_DATA_DIR: at('data'),
      CLAUDE_MEM_FORK_URL: at('repo'), CLAUDE_MEM_FORK_REF: 'main',
      ...env,
    },
  });
  return { code: child.exitCode, output: `${child.stdout}${child.stderr}` };
}

describe.skipIf(process.platform === 'win32')('install-fork.sh', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'install-fork-'));
    for (const dir of ['home', 'tmp', 'claude', 'data']) mkdirSync(at(dir));
    write(at('repo', 'package.json'), '{"name":"claude-mem"}');
    write(at('repo', 'installer.js'), `
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(at('run.json'))}, JSON.stringify({
        args: process.argv.slice(2), autoUpdate: process.env.CLAUDE_MEM_AUTO_UPDATE,
      }));
      if (process.env.FAIL_INSTALLER) process.exit(7);
      const merge = (path, value) => {
        fs.mkdirSync(require('path').dirname(path), { recursive: true });
        fs.writeFileSync(path, JSON.stringify({ ...(fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf-8')) : {}), ...value }));
      };
      merge(${JSON.stringify(settingsPath())}, { INSTALLED: 'yes' });
      merge(${JSON.stringify(marketplacesPath())}, { thedotmack: { source: { repo: 'thedotmack/claude-mem' }, autoUpdate: true } });
    `);
    const npm = write(at('bin', 'npm'), `#!/usr/bin/env bash
set -e
echo "npm $*" >> ${JSON.stringify(at('npm.log'))}
if [ "$1" = ci ] && [ ! -f package-lock.json ]; then echo 'npm ci needs a package-lock.json' >&2; exit 1; fi
if [ "$1" = run ]; then mkdir -p dist/npx-cli && cp installer.js dist/npx-cli/index.js; fi
`);
    chmodSync(npm, 0o755);
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: at('repo') });
      if (done.exitCode !== 0) throw new Error(String(done.stderr));
    };
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'fixture');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('builds the fork, runs its installer and leaves nothing behind', () => {
    const { code, output } = run();
    expect(output).toContain('Installed');
    expect(code).toBe(0);
    expect(readJson(at('run.json')).args).toEqual(['install']);
    expect(readFileSync(at('npm.log'), 'utf-8')).toBe('npm install --ignore-scripts --no-audit --no-fund\nnpm run build\n');
    expect(readdirSync(at('tmp'))).toEqual([]);
  });

  it('updates an existing install, and passes given arguments through', () => {
    markInstalled();
    expect(run().code).toBe(0);
    expect(readJson(at('run.json')).args).toEqual(['update']);
    expect(run(['install', '--provider', 'claude']).code).toBe(0);
    expect(readJson(at('run.json')).args).toEqual(['install', '--provider', 'claude']);
  });

  it('turns off both updaters that would put the upstream build back', () => {
    write(settingsPath(), JSON.stringify({ CLAUDE_MEM_AUTO_UPDATE: 'true', CLAUDE_MEM_MODEL: 'haiku' }));
    write(marketplacesPath(), JSON.stringify({ other: { autoUpdate: true } }));
    expect(run().code).toBe(0);
    expect(readJson(at('run.json')).autoUpdate).toBe('false');
    expect(readJson(settingsPath())).toEqual({ CLAUDE_MEM_AUTO_UPDATE: 'false', CLAUDE_MEM_MODEL: 'haiku', INSTALLED: 'yes' });
    const marketplaces = readJson(marketplacesPath());
    expect(marketplaces.thedotmack.autoUpdate).toBe(false);
    expect(marketplaces.other.autoUpdate).toBe(true);
  });

  it('writes the switch where claude-mem reads it, in both shapes of settings.json', () => {
    write(settingsPath(), JSON.stringify({ env: { CLAUDE_MEM_MODEL: 'haiku' } }));
    expect(run().code).toBe(0);
    expect(readJson(settingsPath()).env).toEqual({ CLAUDE_MEM_MODEL: 'haiku', CLAUDE_MEM_AUTO_UPDATE: 'false' });
    // An `env` block without claude-mem's keys is Claude Code's own.
    write(settingsPath(), JSON.stringify({ env: { PATH_LIKE: 'x' } }));
    expect(run().code).toBe(0);
    expect(readJson(settingsPath())).toMatchObject({ env: { PATH_LIKE: 'x' }, CLAUDE_MEM_AUTO_UPDATE: 'false' });
  });

  it('reports a failed installer with its exit code', () => {
    const { code, output } = run([], { FAIL_INSTALLER: '1' });
    expect(code).toBe(7);
    expect(output).not.toContain('Installed');
    expect(readdirSync(at('tmp'))).toEqual([]);
  });

  it('stops before installing when settings.json cannot be read, and keeps the file', () => {
    write(settingsPath(), '{ broken');
    const { code, output } = run();
    expect(code).not.toBe(0);
    expect(output).toContain('settings.json');
    expect(readFileSync(settingsPath(), 'utf-8')).toBe('{ broken');
    expect(existsSync(at('run.json'))).toBe(false);
  });
});
