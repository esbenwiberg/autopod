import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const imageDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(imageDir, '../../../..');
const execFileAsync = promisify(execFile);

const playwrightBaseTemplates = [
  'Dockerfile.node22-pw',
  'Dockerfile.node22-pw-pg',
  'Dockerfile.node24-pw',
  'Dockerfile.node24-pw-pg',
  'Dockerfile.go124-pw',
  'Dockerfile.python-node-pg',
  'Dockerfile.dotnet10',
  'Dockerfile.dotnet10-go',
];

const workerBaseTemplates = [
  'Dockerfile.dotnet9',
  'Dockerfile.dotnet10',
  'Dockerfile.dotnet10-go',
  'Dockerfile.go124',
  'Dockerfile.go124-pw',
  'Dockerfile.node22',
  'Dockerfile.node22-pw',
  'Dockerfile.node22-pw-pg',
  'Dockerfile.node24',
  'Dockerfile.node24-pw',
  'Dockerfile.node24-pw-pg',
  'Dockerfile.python-node',
  'Dockerfile.python-node-pg',
  'Dockerfile.python312',
];

const daggerBaseTemplates = [
  ['Dockerfile.dotnet9', 'DAGGER_VERSION'],
  ['Dockerfile.dotnet10', 'DAGGER_VERSION'],
  ['Dockerfile.dotnet10-go', 'DAGGER_GO_SDK_VERSION'],
  ['Dockerfile.go124', 'DAGGER_GO_SDK_VERSION'],
  ['Dockerfile.go124-pw', 'DAGGER_GO_SDK_VERSION'],
] as const;

async function readBaseTemplate(filename: string): Promise<string> {
  return readFile(path.join(repoRoot, 'templates/base', filename), 'utf8');
}

async function readScript(filename: string): Promise<string> {
  return readFile(path.join(repoRoot, 'scripts', filename), 'utf8');
}

describe('Node worker process inspection prerequisites', () => {
  it.each(
    workerBaseTemplates.filter((name) => name.startsWith('Dockerfile.node')),
  )('%s installs real procps for mutation-test process trees', async (name) => {
    const dockerfile = await readBaseTemplate(name);
    expect(dockerfile).toMatch(/apt-get install.*?\bprocps\b/s);
    expect(dockerfile).toContain('command -v ps && ps --version');
  });
});

describe('Trusted Pi worker base image prerequisites', () => {
  it.each(
    workerBaseTemplates,
  )('%s extends Node trust with system-managed roots', async (filename) => {
    const dockerfile = await readBaseTemplate(filename);
    const trustIndex = dockerfile.indexOf(
      'ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt',
    );
    expect(trustIndex).toBeGreaterThan(dockerfile.indexOf('ca-certificates'));
    expect(trustIndex).toBeLessThan(dockerfile.indexOf('npm install'));
    expect(dockerfile).not.toContain('NODE_TLS_REJECT_UNAUTHORIZED=0');
    expect(dockerfile).not.toContain('strict-ssl=false');
  });

  it.each(workerBaseTemplates)('%s installs pinned pnpm before using it', async (filename) => {
    const dockerfile = await readBaseTemplate(filename);
    const installIndex = dockerfile.indexOf('npm install -g pnpm@9');
    const workerBuildIndex = dockerfile.indexOf('pnpm --filter @autopod/pi-worker install');

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(workerBuildIndex).toBeGreaterThan(installIndex);
    expect(dockerfile).toContain('command -v pi');
    expect(dockerfile).toContain('$(npm root -g)/@autopod/pi-worker/dist/index.js');
    expect(dockerfile).not.toContain('/usr/local/lib/node_modules/@autopod/pi-worker');
  });
});

describe('Playwright base image templates', () => {
  it.each([
    'Dockerfile.node22-pw',
    'Dockerfile.node22-pw-pg',
    'Dockerfile.node24-pw',
    'Dockerfile.node24-pw-pg',
  ])('%s probes Python venv as the runtime user', async (filename) => {
    const dockerfile = await readBaseTemplate(filename);
    expect(dockerfile).toMatch(/apt-get install.*?\bpython3-venv\b/s);
    expect(dockerfile.indexOf('python3 -m venv /tmp/autopod-venv-probe')).toBeGreaterThan(
      dockerfile.indexOf('USER autopod'),
    );
    expect(dockerfile).toContain('import ensurepip, pip');
  });
  it('covers every template that installs Playwright browsers', async () => {
    const files = await readdir(path.join(repoRoot, 'templates/base'));
    const discovered = [];
    for (const file of files.filter((name) => name.startsWith('Dockerfile.'))) {
      if ((await readBaseTemplate(file)).includes('playwright install --with-deps'))
        discovered.push(file);
    }
    expect(discovered.sort()).toEqual([...playwrightBaseTemplates].sort());
  });

  it.each(
    playwrightBaseTemplates,
  )('%s exports the browser cache path and verifies Chromium launch', async (filename) => {
    const dockerfile = await readBaseTemplate(filename);

    expect(dockerfile).toContain('ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers');
    expect(dockerfile).toContain("const { chromium } = require('playwright')");
    expect(dockerfile).toContain('chromium.launch()');
    expect(dockerfile).toContain('await browser.close()');
    expect(dockerfile).toContain('cannot launch as the runtime user');
    const ownership = dockerfile.indexOf('chown -R autopod:autopod /opt/pw-browsers');
    const probe = dockerfile.indexOf('RUN node -e "const fs');
    const launch = dockerfile.indexOf('RUN node -e "const { chromium }');
    expect(ownership).toBeGreaterThan(dockerfile.indexOf('playwright install --with-deps'));
    expect(probe).toBeGreaterThan(ownership);
    expect(launch).toBeGreaterThan(probe);
    for (const position of [probe, launch]) {
      expect(
        dockerfile
          .slice(0, position)
          .match(/^USER .+$/gm)
          ?.at(-1),
      ).toBe('USER autopod');
    }
    expect(dockerfile).toContain(
      "for (const dir of ['/opt/pw-browsers', '/opt/pw-browsers/.links'])",
    );
    expect(dockerfile).toContain("const probe = dir + '/browser-cache-write-check'");
    expect(dockerfile).toContain('fs.mkdirSync(probe); fs.rmdirSync(probe);');
    expect(dockerfile).toContain('process.exit(1)');
    expect(dockerfile).not.toContain('--no-sandbox');
  });
});

describe('tmux toolchain', () => {
  it('pins and verifies tmux 3.7 in the Pilot base image', async () => {
    const dockerfile = await readBaseTemplate('Dockerfile.node22-pw');

    expect(dockerfile).toContain('ARG TMUX_VERSION=3.7');
    expect(dockerfile).toContain(
      'ARG TMUX_SHA256=2344f191501b8a73eb71dd6c5fd5dcf8c765f5066f34ab46f04b3013dc7bc1a5',
    );
    expect(dockerfile).toContain(
      'https://github.com/tmux/tmux/releases/download/${TMUX_VERSION}/tmux-${TMUX_VERSION}.tar.gz',
    );
    expect(dockerfile).toContain('sha256sum -c');
    expect(dockerfile).toContain('./configure --prefix=/usr/local');
    expect(dockerfile).toContain('tmux -V | grep -Fx "tmux ${TMUX_VERSION}"');
  });
});

describe('PostgreSQL base image templates', () => {
  it('keeps the opt-in .NET 10 pilot on a digest-pinned base with real PG17 binaries', async () => {
    const dockerfile = await readFile(
      path.join(repoRoot, 'templates/pilot/Dockerfile.dotnet10-pg17'),
      'utf8',
    );

    expect(dockerfile).toMatch(/^ARG DOTNET_BASE=\S+\/autopod-dotnet10@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/^FROM \$\{DOTNET_BASE\}$/m);
    expect(dockerfile).toContain('. /etc/os-release');
    expect(dockerfile).toMatch(/\$\{VERSION_CODENAME:\?\}-pgdg/);
    expect(dockerfile).toContain('signed-by=/usr/share/postgresql-common/pgdg/');
    const policy = dockerfile.indexOf('exit 101');
    const common = dockerfile.indexOf(
      'apt-get install -y --no-install-recommends postgresql-common',
    );
    const noCluster = dockerfile.indexOf('create_main_cluster = false');
    const server = dockerfile.indexOf('postgresql-17 postgresql-client-17');
    expect(policy).toBeGreaterThan(-1);
    expect(common).toBeGreaterThan(policy);
    expect(noCluster).toBeGreaterThan(common);
    expect(server).toBeGreaterThan(noCluster);
    expect(dockerfile.indexOf('pg_lsclusters --no-header')).toBeGreaterThan(server);
    expect(dockerfile.indexOf('dpkg-divert --local --rename --remove')).toBeGreaterThan(server);
    expect(dockerfile).toContain('/usr/share/postgresql/17/extension/pgcrypto.control');
    expect(dockerfile).toContain('for binary in initdb pg_ctl postgres psql; do');
    expect(dockerfile).toContain('target="/usr/lib/postgresql/17/bin/$binary"');
    expect(dockerfile).toContain('test -x "$target"');
    expect(dockerfile).toContain('ln -s "$target" "/usr/local/bin/$binary"');
    expect(dockerfile).not.toMatch(/^ENV PATH=.*postgresql/m);
    expect(dockerfile.match(/^USER .+$/gm)).toEqual(['USER root', 'USER autopod']);
    expect(dockerfile).not.toMatch(/^(?:ENTRYPOINT|CMD|COPY|ADD|VOLUME)\s/m);
    expect(dockerfile).not.toMatch(/\bPGDATA\b|\/run\/postgresql|docker\.sock/);
  });

  it.each([
    'node22-pw-pg',
    'node24-pw-pg',
  ])('%s includes jq for database validation', async (template) => {
    const dockerfile = await readBaseTemplate(`Dockerfile.${template}`);

    expect(dockerfile).toMatch(/\n\s+jq \\\n/);
    expect(dockerfile).toContain('command -v jq');
  });

  it.each([
    'node22-pw-pg',
    'node24-pw-pg',
  ])('%s avoids volatile runtime sockets', async (template) => {
    const dockerfile = await readBaseTemplate(`Dockerfile.${template}`);
    const initdbWrapper = await readBaseTemplate('node22-pw-pg-initdb.sh');

    expect(dockerfile).toContain(`FROM node:${template.startsWith('node24') ? 24 : 22}-slim`);
    expect(dockerfile).toContain('postgresql-17');
    expect(dockerfile).toContain('/usr/share/postgresql/17/extension/pgcrypto.control');
    expect(initdbWrapper).toContain("unix_socket_directories = ''");
    expect(dockerfile).toContain(
      'COPY templates/base/node22-pw-pg-initdb.sh /usr/local/bin/initdb',
    );
    expect(initdbWrapper).toContain('real_initdb=/usr/lib/postgresql/17/bin/initdb');
    expect(dockerfile).not.toContain('/var/run/postgresql');
    expect(dockerfile).toContain('ENV PGDATA=/tmp/pgdata');
    expect(dockerfile).toContain('ENV PGHOST=127.0.0.1');
    expect(dockerfile).toContain('ENV PGPORT=5433');
    expect(dockerfile).toContain('for binary in pg_ctl postgres');
    expect(dockerfile).not.toContain('pip install');
  });

  it('makes every successfully initialized cluster TCP-only', async () => {
    const dockerfile = await readBaseTemplate('Dockerfile.node22-pw-pg');
    const tempDir = await mkdtemp(path.join(tmpdir(), 'autopod-initdb-'));

    try {
      const fakeInitdb = path.join(tempDir, 'real-initdb');
      const wrapperPath = path.join(tempDir, 'initdb');
      const fakeScript = `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then
  echo "initdb (PostgreSQL) test"
  exit 0
fi
pgdata=\${PGDATA:-}
expect_pgdata=0
for arg in "$@"; do
  if [ "$expect_pgdata" -eq 1 ]; then
    pgdata=$arg
    expect_pgdata=0
    continue
  fi
  case "$arg" in
    -D|--pgdata) expect_pgdata=1 ;;
    -D?*) pgdata=\${arg#-D} ;;
    --pgdata=*) pgdata=\${arg#--pgdata=} ;;
    -*) ;;
    *) pgdata=$arg ;;
  esac
done
mkdir -p "$pgdata"
printf "#unix_socket_directories = '/var/run/postgresql'\\n" > "$pgdata/postgresql.conf"
`;
      const wrapper = (await readBaseTemplate('node22-pw-pg-initdb.sh')).replace(
        'real_initdb=/usr/lib/postgresql/17/bin/initdb',
        `real_initdb=${JSON.stringify(fakeInitdb)}`,
      );
      await writeFile(fakeInitdb, fakeScript);
      await writeFile(wrapperPath, wrapper);
      await chmod(fakeInitdb, 0o755);
      await chmod(wrapperPath, 0o755);
      await expect(execFileAsync(wrapperPath, ['--version'])).resolves.toMatchObject({
        stdout: 'initdb (PostgreSQL) test\n',
      });

      const cases = [
        { args: ['-D', path.join(tempDir, 'short-option')], pgdata: '' },
        { args: [`--pgdata=${path.join(tempDir, 'long-option')}`], pgdata: '' },
        { args: [path.join(tempDir, 'positional')], pgdata: '' },
        { args: [], pgdata: path.join(tempDir, 'environment') },
      ];
      for (const testCase of cases) {
        await execFileAsync(wrapperPath, testCase.args, {
          env: { ...process.env, PGDATA: testCase.pgdata },
        });
        const clusterPath =
          testCase.pgdata || testCase.args.at(-1)?.replace(/^--pgdata=/, '') || '';
        const config = await readFile(path.join(clusterPath, 'postgresql.conf'), 'utf8');
        expect(config).toContain("#unix_socket_directories = '/var/run/postgresql'");
        expect(config.match(/^unix_socket_directories = ''$/gm)).toHaveLength(1);
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps the Scruffy PostgreSQL smoke on Azure Sandbox and replaces dirty state', async () => {
    const smoke = await readScript('smoke-scruffy-postgres-sandbox.mjs');

    expect(smoke).toContain('SandboxContainerManager.withAzureClient');
    expect(smoke).toContain("const image = requiredEnv('SANDBOX_IMAGE')");
    expect(smoke).toContain('await manager.spawn');
    expect(smoke).toContain('await manager.execInContainer');
    expect(smoke).toContain('test ! -e /var/run/postgresql');
    expect(smoke).toContain('fresh PostgreSQL startup');
    expect(smoke).toContain('initdb -D "$PGDATA" -U scruffy --auth=trust');
    expect(smoke).toContain("rolname = \\'autopod\\'");
    expect(smoke).toContain('pg_ctl -D "$PGDATA" -m fast -w stop');
    expect(smoke).toContain('rm -rf -- "$PGDATA"');
    expect(smoke).toContain('initdb -D "$PGDATA" -U postgres --auth=trust');
    expect(smoke.match(/-l "\$PGDATA\/postgres\.log" -w start/g)).toHaveLength(3);
    expect(smoke).not.toContain('-p 5433" -w start');
    expect(smoke).toContain('createuser -h 127.0.0.1 -p 5433 -U postgres --login scruffy');
    expect(smoke).toContain('createdb -h 127.0.0.1 -p 5433 -U postgres -O scruffy scruffy');
    expect(smoke).toContain('postgresql://scruffy@127.0.0.1:5433/scruffy');
    expect(smoke).toContain('finally {');
    expect(smoke).toContain('await manager.kill(sandboxId)');
    expect(smoke).not.toContain('az acr run');
    expect(smoke).not.toContain('DockerContainerManager');
  });
});

describe('Dagger base image templates', () => {
  it.each(
    daggerBaseTemplates,
  )('%s pins and verifies the Dagger CLI at v0.20.8', async (filename, versionArgument) => {
    const dockerfile = await readBaseTemplate(filename);

    expect(dockerfile).toContain(`ARG ${versionArgument}=v0.20.8`);
    expect(dockerfile).toContain(`DAGGER_VERSION=\${${versionArgument}#v}`);
    expect(dockerfile).toContain(
      `dagger version | grep -Eq "(^|[[:space:]])\${${versionArgument}}([[:space:]]|$)"`,
    );
  });

  it.each(
    daggerBaseTemplates.filter(
      ([, versionArgument]) => versionArgument === 'DAGGER_GO_SDK_VERSION',
    ),
  )('%s keeps the cached Go SDK aligned with the CLI', async (filename, versionArgument) => {
    const dockerfile = await readBaseTemplate(filename);

    expect(dockerfile).toContain('ENV GOTOOLCHAIN=auto');
    expect(dockerfile).toContain(
      `GOSUMDB=sum.golang.org go get dagger.io/dagger@\${${versionArgument}}`,
    );
    const declarations = dockerfile.match(new RegExp(`^ARG ${versionArgument}.*$`, 'gm')) ?? [];
    expect(declarations.length).toBeGreaterThanOrEqual(1);
    expect(declarations.every((line) => line === `ARG ${versionArgument}=v0.20.8`)).toBe(true);
  });
});

// Source contracts complement (and do not replace) scripts/smoke-node24-images.sh.
describe('Node24 family native build contract', () => {
  it.each([
    'node24',
    'node24-pw',
    'node24-pw-pg',
  ])('%s uses matching bundled runtime and headers', async (template) => {
    const dockerfile = await readBaseTemplate(`Dockerfile.${template}`);
    expect(dockerfile).toContain('FROM node:24-slim');
    expect(dockerfile).toContain('python3 build-essential');
    expect(dockerfile).toContain('ENV npm_config_nodedir=/usr/local');
    expect(dockerfile).toContain('USER autopod');
    expect(dockerfile).not.toContain('.local/node24');
  });
});
