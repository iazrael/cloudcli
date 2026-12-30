import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleShellConnection, isLoginShellCommand } from '@/modules/websocket/services/shell-websocket.service.js';

function deferredLaunch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit() {
      exitListener?.({ exitCode: 0 });
    },
    write() {},
    resize() {},
    kill() {
      this.killed = true;
    },
  };
}

test('a stale socket close cannot detach the socket that replaced it', () => {
  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `stale-close-${Date.now()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const firstSocket = createFakeSocket();
  handleShellConnection(firstSocket as never, dependencies);
  firstSocket.emit('message', initMessage);

  const replacementSocket = createFakeSocket();
  handleShellConnection(replacementSocket as never, dependencies);
  replacementSocket.emit('message', initMessage);
  replacementSocket.frames.length = 0;

  // This ordering reproduces a delayed close from a backgrounded mobile tab.
  firstSocket.emit('close');
  pty.emitData('output-after-stale-close');

  assert.equal(pty.killed, false);
  assert.equal(replacementSocket.frames.length, 1);
  assert.match(replacementSocket.frames[0], /output-after-stale-close/);

  pty.emitExit();
});

test('shell output detects and normalizes a wrapped authentication URL', () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `wrapped-url-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'test-command',
    })
  );
  socket.frames.length = 0;

  pty.emitData("Continue in your browser: https://example.com/authorize?\ncode=abc\x1b[0m");

  const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  const authenticationFrame = frames.find((frame) => frame.type === 'auth_url');
  assert.deepEqual(authenticationFrame, {
    type: 'auth_url',
    url: 'https://example.com/authorize?code=abc',
    autoOpen: false,
  });

  pty.emitExit();
});

test('Cursor agent cannot open or reattach a PTY; a plain shell still opens in the same workspace', async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-cursor-owner-'));
  const prior = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  fs.writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  context.after(() => {
    closeConnection();
    if (prior === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = prior;
    fs.rmSync(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  sessionsDb.createAppSession('old-app-id', 'cursor', root, 'Retired');
  sessionsDb.assignProviderSessionId('old-app-id', 'old-native-id');
  sessionsDb.markProviderSessionSuperseded({ providerSessionId: 'superseded-native-id', provider: 'cursor', sessionId: 'old-app-id', jsonlPath: null });
  sessionsDb.createAppSession('active-app-id', 'codex', root, 'Active');
  sessionsDb.assignProviderSessionId('active-app-id', 'active-native-id');
  const socket = createFakeSocket();
  const pty = createFakePty();
  let spawns = 0;
  handleShellConnection(socket as never, {
    isRetiredSessionIdentity: id => sessionsDb.hasRetiredSessionIdentity(id),
    resolveProviderSessionId: () => 'native-id',
    resolveCodexCli: () => ({ command: 'codex', prefixArgs: [] }),
    spawnPty: () => { spawns++; return pty as never; },
  });
  const init = (extra: Record<string, unknown>) => socket.emit('message', JSON.stringify({
    type: 'init', mode: 'agent', projectPath: process.cwd(), ...extra,
  }));
  for (const args of [{ provider: 'cursor' }, { provider: 'claude', sessionId: 'old-app-id', hasSession: true },
    { provider: 'codex', sessionId: 'old-native-id', hasSession: true },
    { provider: 'opencode', sessionId: 'superseded-native-id', hasSession: true },
    { mode: 'command', provider: 'cursor', initialCommand: 'cursor-agent login' },
    { mode: 'command', initialCommand: 'cursor-agent login' }]) {
    init(args);
    assert.equal(JSON.parse(socket.frames.at(-1)!).code, 'PROVIDER_RETIRED');
    assert.equal(spawns, 0);
  }
  init({ mode: 'interactive', provider: 'cursor', sessionId: 'old-app-id' });
  assert.equal(spawns, 1);
  pty.emitExit();
  init({ provider: 'codex', sessionId: 'active-app-id', hasSession: true });
  assert.equal(spawns, 2);
  pty.emitExit();
});

test('shell init launches the selected provider CLI and resumes via provider-native ids', () => {
  const spawned: Array<{ file: string; args: string[] }> = [];
  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: (sessionId: string, provider: string) => (
      provider === 'antigravity' ? `agy-conv-for-${sessionId}` : null
    ),
    spawnPty: (file: string, args: string | string[]) => {
      spawned.push({ file, args: Array.isArray(args) ? args : [args] });
      return pty as never;
    },
  };

  const scenarios = [
    // antigravity with a session must resume through agy's --conversation flag.
    { sessionId: `agy-resume-${Date.now()}`, provider: 'antigravity', hasSession: true, expected: (id: string) => `agy --conversation "agy-conv-for-${id}"`, expectedBanner: 'Antigravity' },
    // antigravity without a session launches a fresh interactive agy.
    { sessionId: `agy-fresh-${Date.now()}`, provider: 'antigravity', hasSession: false, expected: () => 'agy', expectedBanner: 'Antigravity' },
    // zcode has no known resume flag; it always launches its interactive CLI.
    { sessionId: `zcode-fresh-${Date.now()}`, provider: 'zcode', hasSession: true, expected: () => 'zcode', expectedBanner: 'ZCode' },
    // Regression guards: the previously supported providers keep their commands.
    // PowerShell has no `||`, so the resume fallback is spelled per platform.
    { sessionId: `claude-resume-${Date.now()}`, provider: 'claude', hasSession: true, expected: () => (process.platform === 'win32'
      ? 'claude --resume "claude-resume-id"; if ($LASTEXITCODE -ne 0) { claude }'
      : 'claude --resume "claude-resume-id" || claude'), expectedBanner: 'Claude' },
  ] as const;

  for (const scenario of scenarios) {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, {
      ...dependencies,
      resolveProviderSessionId: (sessionId: string, provider: string) => {
        if (provider === 'antigravity') return `agy-conv-for-${sessionId}`;
        if (scenario.expected('').includes('claude --resume')) return 'claude-resume-id';
        return null;
      },
    });
    socket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: process.cwd(),
        sessionId: scenario.sessionId,
        hasSession: scenario.hasSession,
        provider: scenario.provider,
        isPlainShell: false,
        initialCommand: null,
      })
    );

    const shellArgs = spawned.at(-1)?.args ?? [];
    // Windows sessions are wrapped in PowerShell (`-Command`), POSIX shells use `-c`.
    const commandFlag = process.platform === 'win32' ? '-Command' : '-c';
    const shellCommand = shellArgs[shellArgs.indexOf(commandFlag) + 1] ?? '';
    assert.equal(
      shellCommand,
      scenario.expected(scenario.sessionId),
      `${scenario.provider} (hasSession=${scenario.hasSession}) must launch the provider CLI`,
    );

    const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, string>);
    const welcome = frames.find((frame) => frame.type === 'output' && typeof frame.data === 'string' && frame.data.includes('session'));
    assert.match(welcome?.data ?? '', new RegExp(scenario.expectedBanner), 'welcome banner must name the provider');

    pty.emitExit();
  }
});

test('isLoginShellCommand recognizes every provider login command', () => {
  const loginCommands = [
    'agy',
    'claude --dangerously-skip-permissions /login',
    'codex login',
    'codex login --device-auth',
    'zcode login',
    'opencode auth login',
    'claude setup-token',
  ];
  for (const command of loginCommands) {
    assert.equal(isLoginShellCommand(command), true, `should match: ${command}`);
  }

  for (const command of ['claude', 'codex', 'git status', 'npm run build', '']) {
    assert.equal(isLoginShellCommand(command), false, `should not match: ${command}`);
  }
  assert.equal(isLoginShellCommand(null), false);
  assert.equal(isLoginShellCommand(undefined), false);
});

test('bypassPermissions launches claude with --dangerously-skip-permissions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const bypassSocket = createFakeSocket();
  handleShellConnection(bypassSocket as never, dependencies);
  bypassSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-on-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  const defaultSocket = createFakeSocket();
  handleShellConnection(defaultSocket as never, dependencies);
  defaultSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-off-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  assert.deepEqual(spawnedCommands, ['claude --dangerously-skip-permissions', 'claude']);
});

test('bypassPermissions carries through to resumed claude sessions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => 'resumed-session-id',
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-resume-${Date.now()}`,
      hasSession: true,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  assert.equal(spawnedCommands.length, 1);
  // Windows PTYs run Windows PowerShell 5.1, which rejects `||` as a parse error.
  assert.equal(
    spawnedCommands[0],
    os.platform() === 'win32'
      ? 'claude --resume "resumed-session-id" --dangerously-skip-permissions; if ($LASTEXITCODE -ne 0) { claude --dangerously-skip-permissions }'
      : 'claude --resume "resumed-session-id" --dangerously-skip-permissions || claude --dangerously-skip-permissions'
  );
});

test('a missing project directory is reported as an error frame and starts no pty', () => {
  const socket = createFakeSocket();
  let spawnCount = 0;
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => {
      spawnCount += 1;
      return createFakePty() as never;
    },
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      // A project row survives its directory being deleted or unmounted, so
      // this is what the Shell tab sends for a stale sidebar entry.
      projectPath: path.join(os.tmpdir(), `shell-missing-${Date.now()}`),
      sessionId: `missing-path-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
    })
  );

  assert.equal(spawnCount, 0);
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
    [{ type: 'error', message: 'Invalid project path' }]
  );
});

type SpawnCall = { shell: string; args: string[]; command: string; env: Record<string, string | undefined> };

function spawnRecorder(resumeSessionId: string | null = null) {
  const calls: SpawnCall[] = [];
  const dependencies = {
    resolveProviderSessionId: () => resumeSessionId,
    resolveCodexCli: () => ({ command: 'codex', prefixArgs: [] }),
    spawnPty: (shell: string, args: string | string[], options?: { env?: Record<string, string | undefined> }) => {
      calls.push({
        shell,
        args: Array.isArray(args) ? args : [args],
        command: Array.isArray(args) ? args[args.length - 1] : args,
        env: options?.env ?? {},
      });
      return createFakePty() as never;
    },
  };
  return { calls, dependencies };
}

let launchCount = 0;

function launch(
  dependencies: ReturnType<typeof spawnRecorder>['dependencies'],
  init: Record<string, unknown>,
  projectPath = process.cwd()
) {
  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  launchCount += 1;
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath,
      sessionId: `scheme-${launchCount}-${Date.now()}`,
      hasSession: false,
      ...init,
    })
  );
  return socket;
}

type ClaudeConfigFixture = {
  configHome: string;
  home: string;
  projectPath: string;
  write: (filePath: string, contents: unknown) => void;
};

/**
 * Runs `body` against a throwaway CLAUDE_CONFIG_DIR, HOME and project folder,
 * so the user's real Claude config and app data folder never leak into (or
 * out of) the tests. `homeName` names the HOME folder, to test awkward paths.
 */
function withClaudeConfig(body: (fixture: ClaudeConfigFixture) => void, homeName = 'home') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-claude-theme-'));
  const configHome = path.join(root, 'config');
  const home = path.join(root, homeName);
  const projectPath = path.join(root, 'project');
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const savedEnv = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.CLAUDE_CONFIG_DIR = configHome;
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const write = (filePath: string, contents: unknown) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof contents === 'string' ? contents : JSON.stringify(contents));
  };

  try {
    body({ configHome, home, projectPath, write });
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The server-owned settings file a light launch points `--settings` at. The
// default fixture HOME has no quote in it, so bash quoting is a plain wrap.
const themeSettingsPath = (theme: string) =>
  path.join(os.homedir(), '.cloudcli', `claude-shell-theme-${theme}.json`);
const themeFlag = (theme: string) => ` --settings '${themeSettingsPath(theme)}'`;

// The flag outranks the user's own settings, so a dark Shell tab must not send
// one: it would turn a daltonized or ANSI theme back into the plain dark one.
test('a dark Shell tab launches claude exactly as before, whatever the user theme is', () => {
  withClaudeConfig(({ configHome, home, projectPath, write }) => {
    write(path.join(configHome, 'settings.json'), { theme: 'dark-daltonized' });
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(dependencies, { provider: 'claude', colorScheme: 'dark' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'dark', bypassPermissions: true }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'dark', hasSession: true }, projectPath);
    launch(dependencies, { provider: 'claude' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'sepia' }, projectPath);

    if (os.platform() !== 'win32') {
      assert.deepEqual(
        calls.map((call) => call.command),
        [
          'claude',
          'claude --dangerously-skip-permissions',
          'claude --resume "resumed-session-id" || claude',
          'claude',
          'claude',
        ]
      );
    }
    assert.equal(calls[0].env.COLORFGBG, '15;0');
    assert.equal(calls[3].env.COLORFGBG, process.env.COLORFGBG);
    assert.equal(calls[4].env.COLORFGBG, process.env.COLORFGBG);
    assert.equal(fs.existsSync(path.join(home, '.cloudcli')), false, 'a dark launch writes no file');
  });
});

// Claude Code defaults to its dark theme whatever the terminal looks like, so a
// light Shell tab showed dark prompt bands until the launch carried a light one.
test('a light Shell tab swaps a dark Claude theme for its light variant', () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, 'light'],
    ['dark', 'light'],
    ['dark-daltonized', 'light-daltonized'],
    ['dark-ansi', 'light-ansi'],
  ];

  for (const [userTheme, expectedTheme] of cases) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      if (userTheme) {
        write(path.join(configHome, 'settings.json'), { theme: userTheme, verbose: true });
      }
      const { calls, dependencies } = spawnRecorder();

      launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.equal(calls.length, 1);
      if (os.platform() !== 'win32') {
        assert.equal(calls[0].command, `claude${themeFlag(expectedTheme)}`, `user theme ${userTheme}`);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(themeSettingsPath(expectedTheme), 'utf8')), {
        theme: expectedTheme,
      });
      assert.equal(calls[0].env.COLORFGBG, '0;15');
    });
  }
});

test('a light Shell tab keeps a light, auto or custom theme the user chose', () => {
  for (const userTheme of ['light', 'light-daltonized', 'light-ansi', 'auto', 'custom:solarized']) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      write(path.join(configHome, 'settings.json'), { theme: userTheme });
      const { calls, dependencies } = spawnRecorder();

      launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.deepEqual(calls.map((call) => call.command), ['claude'], `user theme ${userTheme}`);
      assert.equal(calls[0].env.COLORFGBG, '0;15');
    });
  }
});

// Mirrors resolveSetting("theme") of Claude Code 2.1.280: local, project and user
// settings first, then the legacy `theme` key of the global config.
test('the Claude theme is read in the CLI order, including the legacy global config', () => {
  const lightLaunch = (projectPath: string) => {
    const { calls, dependencies } = spawnRecorder();
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    return calls[0].command;
  };
  if (os.platform() === 'win32') {
    return;
  }

  withClaudeConfig(({ configHome, projectPath, write }) => {
    write(path.join(configHome, '.claude.json'), { theme: 'dark-daltonized' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`);

    write(path.join(configHome, 'settings.json'), { theme: 'sepia' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`, 'invalid value is unset');

    write(path.join(configHome, 'settings.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`, 'settings beat legacy config');

    write(path.join(projectPath, '.claude', 'settings.json'), { theme: 'light' });
    assert.equal(lightLaunch(projectPath), 'claude', 'project settings beat user settings');

    write(path.join(projectPath, '.claude', 'settings.local.json'), { theme: 'dark-daltonized' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`, 'local beats project');
  });

  withClaudeConfig(({ configHome, projectPath, write }) => {
    write(path.join(configHome, '.claude.json'), { theme: 'dark-daltonized' });
    write(path.join(configHome, '.config.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`, 'legacy .config.json wins');
  });

  // Without CLAUDE_CONFIG_DIR the CLI reads ~/.claude/settings.json and ~/.claude.json.
  withClaudeConfig(({ projectPath, write }) => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const home = process.env.HOME as string;
    write(path.join(home, '.claude.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`);

    write(path.join(home, '.claude', 'settings.json'), { theme: 'light-daltonized' });
    assert.equal(lightLaunch(projectPath), 'claude');
  });
});

test('an unreadable or unparsable Claude config counts as unset and never blocks the launch', () => {
  withClaudeConfig(({ configHome, projectPath, write }) => {
    // A directory where a file is expected fails to read with EISDIR.
    fs.mkdirSync(path.join(configHome, 'settings.json'));
    write(path.join(configHome, '.claude.json'), '{"theme": "dark-daltonized",');
    write(path.join(projectPath, '.claude', 'settings.local.json'), 'not json');
    write(path.join(projectPath, '.claude', 'settings.json'), '["dark-ansi"]');
    const { calls, dependencies } = spawnRecorder();

    const socket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light')}`);
    }
    const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
    assert.deepEqual(frames.map((frame) => frame.type), ['output', 'claude_theme']);
  });
});

// The project can be a cloned repository, and the repository decides what its
// `.claude/settings.local.json` is. Reading a symlink to a FIFO blocked the
// server until something wrote to it; one to /dev/zero exhausted its memory.
test('a Claude config that is not a regular file is skipped without being opened', (t) => {
  if (os.platform() === 'win32') {
    t.skip('needs mkfifo and /dev/null');
    return;
  }
  withClaudeConfig(({ configHome, projectPath }) => {
    const fifoPath = path.join(projectPath, 'settings.fifo');
    execFileSync('mkfifo', [fifoPath]);
    fs.mkdirSync(path.join(projectPath, '.claude'));
    fs.symlinkSync(fifoPath, path.join(projectPath, '.claude', 'settings.local.json'));
    fs.symlinkSync('/dev/null', path.join(projectPath, '.claude', 'settings.json'));
    fs.symlinkSync(os.tmpdir(), path.join(configHome, 'settings.json'));
    // A reader that opened the FIFO would get a dark-daltonized theme from this
    // writer (and so launch light-daltonized) instead of blocking forever. A
    // launch that skips it falls through to the default dark theme.
    const writer = spawn('sh', ['-c', `printf %s '{"theme":"dark-daltonized"}' > "$0"`, fifoPath], {
      stdio: 'ignore',
    });
    try {
      const { calls, dependencies } = spawnRecorder();
      const startedAt = Date.now();

      const socket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.ok(Date.now() - startedAt < 1000, 'the launch did not wait for the FIFO');
      assert.deepEqual(calls.map((call) => call.command), [`claude${themeFlag('light')}`]);
      const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
      assert.deepEqual(frames.map((frame) => frame.type), ['output', 'claude_theme']);
    } finally {
      writer.kill();
    }
  });
});

test('an oversized Claude config is skipped without being read', (t) => {
  withClaudeConfig(({ configHome, projectPath }) => {
    const settingsPath = path.join(configHome, 'settings.json');
    // The CLI refuses settings files over 2 MiB. A sparse tail takes the file
    // past that cap without using the disk.
    fs.writeFileSync(settingsPath, '{"theme":"dark-daltonized"}');
    fs.truncateSync(settingsPath, 2 * 1024 * 1024 + 1);
    const readFileSync = t.mock.method(fs, 'readFileSync');
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    const readPaths = readFileSync.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(readPaths.includes(settingsPath), false, 'the oversized file was read');
    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light')}`);
    }
  });
});

test('the legacy global config may be bigger than a settings file', () => {
  withClaudeConfig(({ configHome, projectPath, write }) => {
    // `~/.claude.json` keeps per-project history and can grow to several MB.
    write(path.join(configHome, '.claude.json'), {
      theme: 'dark-daltonized',
      padding: 'x'.repeat(3 * 1024 * 1024),
    });
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light-daltonized')}`);
    }
  });
});

test('the light theme rides along with bypass and resume launches', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(
      dependencies,
      { hasSession: true, provider: 'claude', bypassPermissions: true, colorScheme: 'light' },
      projectPath
    );

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      const flags = ` --dangerously-skip-permissions${themeFlag('light')}`;
      assert.equal(calls[0].command, `claude --resume "resumed-session-id"${flags} || claude${flags}`);
    }
  });
});

// The file lives in the app's own data folder: the user's Claude config and
// the project are only ever read.
test('the light theme settings file is written once to the app data folder', () => {
  withClaudeConfig(({ configHome, home, projectPath, write }) => {
    write(path.join(configHome, 'settings.json'), { theme: 'dark-daltonized' });
    const configBefore = fs.readdirSync(configHome).sort();
    const settingsPath = path.join(home, '.cloudcli', 'claude-shell-theme-light-daltonized.json');
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{"theme":"light-daltonized"}\n');

    // Unchanged contents are not rewritten.
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(settingsPath, past, past);
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.statSync(settingsPath).mtimeMs, past.getTime());

    // Stale contents are replaced.
    fs.writeFileSync(settingsPath, '{"theme":"dark"}');
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{"theme":"light-daltonized"}\n');

    assert.equal(calls.length, 3);
    assert.deepEqual(fs.readdirSync(path.join(home, '.cloudcli')), ['claude-shell-theme-light-daltonized.json']);
    assert.deepEqual(fs.readdirSync(configHome).sort(), configBefore);
    assert.equal(fs.existsSync(path.join(projectPath, '.claude')), false);
  });
});

// Windows runs the command through `powershell.exe -Command`, which is why the
// theme travels as a file path: PowerShell strips the double quotes of inline
// JSON when it hands an argument to a native program.
test('the settings file path is quoted for bash and for PowerShell', (t) => {
  if (os.platform() === 'win32') {
    t.skip('asserts the bash launch and POSIX paths first');
    return;
  }
  withClaudeConfig(({ home, projectPath }) => {
    const settingsPath = path.join(home, '.cloudcli', 'claude-shell-theme-light.json');
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'light', hasSession: true }, projectPath);
    t.mock.method(os, 'platform', () => 'win32');
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'light', hasSession: true }, projectPath);

    const bashFlag = ` --settings '${settingsPath.replace(/'/g, `'\\''`)}'`;
    const powerShellFlag = ` --settings '${settingsPath.replace(/['\u2019]/g, '$&$&')}'`;
    assert.ok(settingsPath.includes("it's a \u2019quoted\u2019 home"), settingsPath);
    assert.deepEqual(calls.map((call) => [call.shell, ...call.args]), [
      ['bash', '-c', `claude${bashFlag}`],
      ['bash', '-c', `claude --resume "resumed-session-id"${bashFlag} || claude${bashFlag}`],
      ['powershell.exe', '-Command', `claude${powerShellFlag}`],
      [
        'powershell.exe',
        '-Command',
        `claude --resume "resumed-session-id"${powerShellFlag}; if ($LASTEXITCODE -ne 0) { claude${powerShellFlag} }`,
      ],
    ]);
    // Spelled out once, so the escaping above is not only checked against itself.
    assert.ok(calls[0].command.endsWith(`/it'\\''s a \u2019quoted\u2019 home/.cloudcli/claude-shell-theme-light.json'`));
    assert.ok(calls[2].command.endsWith(`/it''s a \u2019\u2019quoted\u2019\u2019 home/.cloudcli/claude-shell-theme-light.json'`));
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { theme: 'light' });
  }, "it's a \u2019quoted\u2019 home");
});

test('a settings file that cannot be written drops the flag, logs once and still launches', (t) => {
  withClaudeConfig(({ home, projectPath, write }) => {
    // A file where the app data folder should be makes every write fail.
    write(path.join(home, '.cloudcli'), 'not a folder');
    const warn = t.mock.method(console, 'warn', () => undefined);
    const { calls, dependencies } = spawnRecorder();

    const firstSocket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    const secondSocket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.deepEqual(calls.map((call) => call.command), ['claude', 'claude']);
    assert.deepEqual(calls.map((call) => call.env.COLORFGBG), ['0;15', '0;15']);
    // The CLI paints its dark default in either app theme, so no restart hint.
    for (const socket of [firstSocket, secondSocket]) {
      const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
      assert.deepEqual(frames.map((frame) => frame.type), ['output']);
    }
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /Claude theme settings file/);
  });
});

// A running CLI keeps its launch-time colours. The client is told the theme the
// pty's claude was launched for, also when it reattaches later in another theme,
// so the Shell can suggest a restart when they differ.
test('claude launches report the app theme they started in, also on reattach', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder();
    const themeFrames = (socket: ReturnType<typeof createFakeSocket>) =>
      socket.frames
        .map((frame) => JSON.parse(frame) as Record<string, unknown>)
        .filter((frame) => frame.type === 'claude_theme');
    const sessionId = `claude-theme-${Date.now()}`;
    const attach = (colorScheme: string) => {
      const socket = createFakeSocket();
      handleShellConnection(socket as never, dependencies);
      socket.emit(
        'message',
        JSON.stringify({ type: 'init', projectPath, sessionId, hasSession: false, provider: 'claude', colorScheme })
      );
      return socket;
    };

    const firstSocket = attach('light');
    const reattachedSocket = attach('dark');

    assert.equal(calls.length, 1, 'the second init reattached to the running pty');
    assert.deepEqual(themeFrames(firstSocket), [{ type: 'claude_theme', colorScheme: 'light' }]);
    assert.deepEqual(themeFrames(reattachedSocket), [{ type: 'claude_theme', colorScheme: 'light' }]);

    const darkSocket = launch(dependencies, { provider: 'claude', colorScheme: 'dark' }, projectPath);
    assert.deepEqual(themeFrames(darkSocket), [{ type: 'claude_theme', colorScheme: 'dark' }]);

    const silentLaunches = [
      launch(dependencies, { provider: 'claude' }, projectPath),
      launch(dependencies, { provider: 'claude', initialCommand: 'claude /login', colorScheme: 'light' }, projectPath),
      launch(dependencies, { provider: 'codex', colorScheme: 'light' }, projectPath),
      launch(dependencies, { provider: 'plain-shell', isPlainShell: true, colorScheme: 'light' }, projectPath),
    ];
    assert.deepEqual(silentLaunches.map(themeFrames), [[], [], [], []]);
  });
});

// A restart only helps when the CLI's colours follow the app theme. A light or
// custom theme the user chose paints the same in either app theme.
test('the restart hint is only offered when a restart would change the CLI colours', () => {
  for (const [userTheme, expectsHint] of [
    ['dark-daltonized', true],
    ['auto', true],
    ['light', false],
    ['light-daltonized', false],
    ['custom:mine', false],
  ] as const) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      write(path.join(configHome, 'settings.json'), { theme: userTheme });
      const { dependencies } = spawnRecorder();

      for (const colorScheme of ['light', 'dark']) {
        const socket = launch(dependencies, { provider: 'claude', colorScheme }, projectPath);
        const themeFrames = socket.frames
          .map((frame) => JSON.parse(frame) as Record<string, unknown>)
          .filter((frame) => frame.type === 'claude_theme');
        assert.deepEqual(
          themeFrames,
          expectsHint ? [{ type: 'claude_theme', colorScheme }] : [],
          `${userTheme} in a ${colorScheme} tab`,
        );
      }
    });
  }
});

test('other shells and initial commands only get the COLORFGBG hint', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder();
    const loginCommand = 'claude --dangerously-skip-permissions /login';

    launch(
      dependencies,
      { provider: 'plain-shell', isPlainShell: true, initialCommand: 'npx task-master init', colorScheme: 'light' },
      projectPath
    );
    launch(dependencies, { provider: 'claude', initialCommand: loginCommand, colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'codex', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'codex', colorScheme: 'dark' }, projectPath);

    assert.deepEqual(
      calls.slice(0, 2).map((call) => call.command),
      ['npx task-master init', loginCommand]
    );
    assert.equal(calls[2].command, calls[3].command);
    assert.doesNotMatch(calls[2].command, /--settings/);
    assert.deepEqual(
      calls.map((call) => call.env.COLORFGBG),
      ['0;15', '0;15', '0;15', '15;0']
    );
  });
});

const MINUTE_MS = 60 * 1000;

/**
 * Starts a plain shell on a fake pty with the clock and timers mocked, so a
 * test can detach it and step through the 30 minute timeout.
 */
function startShellWithMockedClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log = t.mock.method(console, 'log', () => undefined);

  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  // The mocked clock starts at 0 in every test, so a time-based id would repeat.
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `detached-${randomUUID()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const attach = () => {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', initMessage);
    return socket;
  };

  t.after(() => {
    // Drops the session from the module's registry so tests stay independent.
    pty.emitExit();
  });

  return {
    pty,
    attach,
    socket: attach(),
    tick: (milliseconds: number) => t.mock.timers.tick(milliseconds),
    cleanupLogs: () =>
      log.mock.calls
        .map((call) => String(call.arguments[0]))
        .filter((line) => line.includes('Ending detached shell session')),
  };
}

test('a detached pty that stays quiet is ended after 30 minutes', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  assert.deepEqual(shell.cleanupLogs(), []);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
  assert.equal(shell.cleanupLogs().length, 1);
  assert.match(shell.cleanupLogs()[0], /30 minutes without a client or output/);
});

test('output from a detached pty restarts its countdown', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('still working');

  // 40 minutes after the detach, but only 20 after the last output.
  shell.tick(20 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  shell.tick(10 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('a detached pty that keeps producing output is not ended', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  for (let step = 0; step < 24; step += 1) {
    shell.tick(25 * MINUTE_MS);
    shell.pty.emitData(`progress ${step}`);
  }

  assert.equal(shell.pty.killed, false);

  // Once it goes quiet it gets the usual 30 minutes and no more.
  shell.tick(30 * MINUTE_MS);
  assert.equal(shell.pty.killed, true);
});

test('output from before the detach does not shorten the timeout', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.pty.emitData('last output while attached');
  shell.tick(29 * MINUTE_MS);
  shell.socket.emit('close');

  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('reattaching cancels the cleanup and replays what the pty printed meanwhile', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('printed-while-detached');

  const returningSocket = shell.attach();
  assert.ok(returningSocket.frames.some((frame) => frame.includes('printed-while-detached')));

  shell.tick(24 * 60 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  // A later detach starts a fresh countdown.
  returningSocket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('codex login and interactive codex shells use the resolved Codex CLI instead of bare PATH lookup', () => {
  const spawned: Array<{ file: string; args: string[] }> = [];
  const pty = createFakePty();
  const bundledSpec = {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    prefixArgs: ['D:\\Projects\\cloudcli\\node_modules\\@openai\\codex\\bin\\codex.js'],
  };
  const expectedInvocation = process.platform === 'win32'
    ? `& '${bundledSpec.command}' '${bundledSpec.prefixArgs[0]}'`
    : `'${bundledSpec.command}' '${bundledSpec.prefixArgs[0]}'`;

  const commandFlag = process.platform === 'win32' ? '-Command' : '-c';
  const readSpawnedCommand = () => {
    const args = spawned.at(-1)?.args ?? [];
    return args[args.indexOf(commandFlag) + 1] ?? '';
  };

  const runInit = (
    payload: Record<string, unknown>,
    options: {
      resolveProviderSessionId?: () => string | null;
      resolveCodexCli?: () => { command: string; prefixArgs: string[] } | null;
    } = {},
  ) => {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, {
      resolveProviderSessionId: options.resolveProviderSessionId ?? (() => null),
      spawnPty: (file: string, args: string | string[]) => {
        spawned.push({ file, args: Array.isArray(args) ? args : [args] });
        return pty as never;
      },
      resolveCodexCli: options.resolveCodexCli ?? (() => bundledSpec),
    });
    socket.emit('message', JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      ...payload,
    }));
    const command = readSpawnedCommand();
    pty.emitExit();
    return command;
  };

  // Settings login modal sends a plain-shell `codex login` (or `--device-auth` in platform mode).
  assert.equal(
    runInit({
      sessionId: `codex-login-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'codex login',
    }),
    `${expectedInvocation} login`,
  );

  assert.equal(
    runInit({
      sessionId: `codex-device-login-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'codex login --device-auth',
    }),
    `${expectedInvocation} login --device-auth`,
  );

  // Interactive Codex shell tab (fresh and resumed).
  assert.equal(
    runInit({
      sessionId: `codex-fresh-${Date.now()}`,
      hasSession: false,
      provider: 'codex',
      isPlainShell: false,
      initialCommand: null,
    }),
    expectedInvocation,
  );

  assert.equal(
    runInit(
      {
        sessionId: `codex-resume-${Date.now()}`,
        hasSession: true,
        provider: 'codex',
        isPlainShell: false,
        initialCommand: null,
      },
      { resolveProviderSessionId: () => 'codex-thread-123' },
    ),
    process.platform === 'win32'
      ? `${expectedInvocation} resume "codex-thread-123"; if ($LASTEXITCODE -ne 0) { ${expectedInvocation} }`
      : `${expectedInvocation} resume "codex-thread-123" || ${expectedInvocation}`,
  );

  // Commands that merely start with `codex-` or mention `codex` later are left untouched.
  assert.equal(
    runInit({
      sessionId: `codex-prefix-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'codex-helper --version',
    }),
    'codex-helper --version',
  );

  // When no Codex CLI can be resolved, fall back to the bare command.
  assert.equal(
    runInit(
      {
        sessionId: `codex-fallback-${Date.now()}`,
        hasSession: false,
        provider: 'plain-shell',
        isPlainShell: true,
        initialCommand: 'codex login',
      },
      { resolveCodexCli: () => null },
    ),
    'codex login',
  );
});

test('bundled codex shell command executes cleanly under the platform shell', { timeout: 10_000 }, async () => {
  const spawned: Array<{ file: string; args: string[] }> = [];
  const pty = createFakePty();
  const socket = createFakeSocket();
  const launchReady = deferredLaunch();

  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => null,
    spawnPty: (file: string, args: string | string[]) => {
      spawned.push({ file, args: Array.isArray(args) ? args : [args] });
      launchReady.resolve();
      return pty as never;
    },
  });

  socket.emit('message', JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `codex-version-exec-${Date.now()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'codex --version',
  }));
  await launchReady.promise;
  pty.emitExit();

  const launch = spawned.at(-1);
  assert.ok(launch, 'shell init must spawn a shell command');

  const output = execFileSync(launch.file, launch.args, { encoding: 'utf8' });
  assert.match(output, /codex-cli\s+\d+\.\d+\.\d+/i);
});

test('a relative CODEX_CLI_PATH still runs when the shell starts in another project directory', { timeout: 10_000 }, async () => {
  const previousOverride = process.env.CODEX_CLI_PATH;
  process.env.CODEX_CLI_PATH = './node_modules/@openai/codex/bin/codex.js';
  try {
    const spawned: Array<{ file: string; args: string[]; cwd?: string }> = [];
    const pty = createFakePty();
    const socket = createFakeSocket();
  const launchReady = deferredLaunch();
    const otherProjectDir = path.join(process.cwd(), 'server');

    handleShellConnection(socket as never, {
      resolveProviderSessionId: () => null,
      spawnPty: (file: string, args: string | string[], options?: { cwd?: string }) => {
        spawned.push({
          file,
          args: Array.isArray(args) ? args : [args],
          cwd: options?.cwd,
        });
        launchReady.resolve();
      return pty as never;
      },
    });

    socket.emit('message', JSON.stringify({
      type: 'init',
      projectPath: otherProjectDir,
      sessionId: `codex-relative-override-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'codex --version',
    }));
    await launchReady.promise;
  pty.emitExit();

    const launch = spawned.at(-1);
    assert.ok(launch, 'shell init must spawn a shell command');
    assert.equal(launch.cwd, otherProjectDir);

    const output = execFileSync(launch.file, launch.args, {
      cwd: otherProjectDir,
      encoding: 'utf8',
    });
    assert.match(output, /codex-cli\s+\d+\.\d+\.\d+/i);
  } finally {
    if (previousOverride === undefined) {
      delete process.env.CODEX_CLI_PATH;
    } else {
      process.env.CODEX_CLI_PATH = previousOverride;
    }
  }
});

test('interactive mode spawns an interactive shell directly in the project cwd without bash -c or cd wrapping', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-interactive-'));
  const projectDir = path.join(root, '项目 工作树 A');
  fs.mkdirSync(projectDir, { recursive: true });
  const expectedRealCwd = fs.realpathSync(projectDir);

  try {
    const spawned: Array<{ file: string; args: string[]; cwd?: string }> = [];
    const fakePty = createFakePty();
    const socket = createFakeSocket();

    handleShellConnection(socket as never, {
      resolveProviderSessionId: () => null,
      spawnPty: (file: string, args: string | string[], options?: { cwd?: string }) => {
        spawned.push({
          file,
          args: Array.isArray(args) ? args : [args],
          cwd: options?.cwd,
        });
        return fakePty as never;
      },
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: projectDir,
        cols: 100,
        rows: 30,
      }),
    );

    assert.equal(spawned.length, 1);
    const launchCall = spawned[0];
    assert.equal(launchCall.cwd, expectedRealCwd);
    if (os.platform() === 'win32') {
      assert.ok(
        launchCall.file.toLowerCase().endsWith('pwsh.exe') ||
          launchCall.file.toLowerCase().endsWith('powershell.exe'),
      );
      assert.equal(launchCall.args.includes('-Command'), false);
    } else {
      assert.deepEqual(launchCall.args, ['-i']);
      assert.equal(launchCall.args.includes('-c'), false);
    }

    fakePty.emitExit();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('switching chat sessionIds 10 times in the same project reattaches to the same interactive PTY without colliding with agent or command PTYs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-reuse-'));
  const projectDir = path.join(root, 'workspace');
  const symlinkDir = path.join(root, 'workspace-link');
  const otherWorktreeDir = path.join(root, 'worktree-b');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(otherWorktreeDir, { recursive: true });
  fs.symlinkSync(projectDir, symlinkDir, 'dir');

  const ptys: Array<ReturnType<typeof createFakePty>> = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => {
      const next = createFakePty();
      ptys.push(next);
      return next as never;
    },
  };

  try {
    // Switch across 10 different chat sessionIds (including via symlink to the same real directory)
    for (let i = 0; i < 10; i += 1) {
      const socket = createFakeSocket();
      handleShellConnection(socket as never, dependencies, { user: { id: 42 } } as never);
      socket.emit(
        'message',
        JSON.stringify({
          type: 'init',
          mode: 'interactive',
          projectPath: i % 2 === 0 ? projectDir : symlinkDir,
          sessionId: `chat-session-${i}`,
          hasSession: true,
        }),
      );
    }

    assert.equal(ptys.length, 1, 'all 10 session switches in the same directory must share one interactive PTY');

    // Switching to another worktree spawns an isolated PTY
    const otherTreeSocket = createFakeSocket();
    handleShellConnection(otherTreeSocket as never, dependencies, { user: { id: 42 } } as never);
    otherTreeSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: otherWorktreeDir,
      }),
    );
    assert.equal(ptys.length, 2, 'another worktree directory must get its own PTY');

    // Another authenticated user in the original directory must NOT hijack user 42's PTY
    const otherUserSocket = createFakeSocket();
    handleShellConnection(otherUserSocket as never, dependencies, { user: { id: 99 } } as never);
    otherUserSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: projectDir,
      }),
    );
    assert.equal(ptys.length, 3, 'different authenticated users must not share PTYs');

    // Explicit command and agent launches in the same directory for user 42 must NOT hijack the interactive shell
    const commandSocket = createFakeSocket();
    handleShellConnection(commandSocket as never, dependencies, { user: { id: 42 } } as never);
    commandSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'command',
        projectPath: projectDir,
        initialCommand: 'echo hi-one-very-long-command-prefix-a',
      }),
    );
    assert.equal(ptys.length, 4);

    // Two long commands sharing >16 bytes prefix must not collide via truncated base64 hash
    const secondCommandSocket = createFakeSocket();
    handleShellConnection(secondCommandSocket as never, dependencies, { user: { id: 42 } } as never);
    secondCommandSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'command',
        projectPath: projectDir,
        initialCommand: 'echo hi-one-very-long-command-prefix-b',
      }),
    );
    assert.equal(ptys.length, 5, 'commands sharing a long prefix must not collide');

    const agentSocket = createFakeSocket();
    handleShellConnection(agentSocket as never, dependencies, { user: { id: 42 } } as never);
    agentSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'agent',
        projectPath: projectDir,
        provider: 'claude',
      }),
    );
    assert.equal(ptys.length, 6, 'agent CLI launch must not collide with interactive shell');
  } finally {
    for (const activePty of ptys) {
      activePty.emitExit();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a replaced socket can no longer write input or resize the active PTY, and deleted directories reject reconnects', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-epoch-'));
  const projectDir = path.join(root, 'ephemeral-project');
  fs.mkdirSync(projectDir, { recursive: true });

  const writes: string[] = [];
  const resizes: Array<[number, number]> = [];
  const fakePty = {
    ...createFakePty(),
    write(chunk: string) {
      writes.push(chunk);
    },
    resize(cols: number, rows: number) {
      resizes.push([cols, rows]);
    },
  };

  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => fakePty as never,
  };

  try {
    const firstSocket = createFakeSocket();
    handleShellConnection(firstSocket as never, dependencies, { user: { id: 7 } } as never);
    firstSocket.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );

    const secondSocket = createFakeSocket();
    handleShellConnection(secondSocket as never, dependencies, { user: { id: 7 } } as never);
    secondSocket.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );

    // Stale first socket tries to inject input and resize after secondSocket took ownership
    firstSocket.emit('message', JSON.stringify({ type: 'input', data: 'rm -rf /\n' }));
    firstSocket.emit('message', JSON.stringify({ type: 'resize', cols: 20, rows: 5 }));

    // Active second socket writes and resizes normally
    secondSocket.emit('message', JSON.stringify({ type: 'input', data: 'pwd\n' }));
    secondSocket.emit('message', JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));

    assert.deepEqual(writes, ['pwd\n']);
    assert.deepEqual(resizes, [[120, 40]]);

    // Delete the directory on disk, then attempt to reconnect from a third socket
    fs.rmSync(projectDir, { recursive: true, force: true });
    const thirdSocket = createFakeSocket();
    handleShellConnection(thirdSocket as never, dependencies, { user: { id: 7 } } as never);
    thirdSocket.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );

    const thirdFrames = thirdSocket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
    assert.deepEqual(thirdFrames, [{ type: 'error', message: 'Invalid project path' }]);
  } finally {
    fakePty.emitExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PTY exit emits a structured exit frame and real interactive PTY preserves manual cd across reconnect until forceRestart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-real-pty-'));
  const projectDir = path.join(root, '测试 目录');
  const subDir = path.join(projectDir, 'child-dir');
  fs.mkdirSync(subDir, { recursive: true });
  const realProjectDir = fs.realpathSync(projectDir);
  const realSubDir = fs.realpathSync(subDir);

  const waitForOutput = (
    socket: ReturnType<typeof createFakeSocket>,
    predicate: (combined: string) => boolean,
    timeoutMs = 6000,
  ) =>
    new Promise<string>((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        const combined = socket.frames
          .map((frame) => JSON.parse(frame) as { type: string; data?: string })
          .filter((frame) => frame.type === 'output' && typeof frame.data === 'string')
          .map((frame) => frame.data!)
          .join('');
        if (predicate(combined)) {
          resolve(combined);
          return;
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for PTY output. Got:\n${combined}`));
          return;
        }
        setTimeout(check, 25);
      };
      check();
    });

  const dependencies = {
    resolveProviderSessionId: () => null,
  };

  let activeSocket: ReturnType<typeof createFakeSocket> | null = null;
  try {
    const firstSocket = createFakeSocket();
    activeSocket = firstSocket;
    handleShellConnection(firstSocket as never, dependencies, { user: { id: 102 } } as never);
    firstSocket.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );

    const pwdCmd = os.platform() === 'win32'
      ? 'Write-Output "PID1:$PID|CWD1:$((Get-Location).Path)"\r'
      : 'printf "PID1:%s|CWD1:%s\\n" "$$" "$PWD"\n';
    firstSocket.emit('message', JSON.stringify({ type: 'input', data: pwdCmd }));
    const out1 = await waitForOutput(firstSocket, (text) => text.includes(`CWD1:${realProjectDir}`));
    const pid1Match = out1.match(/PID1:(\d+)\|/);
    assert.ok(pid1Match?.[1], 'must capture initial shell PID');
    const pid1 = pid1Match[1];

    // Manually cd inside the interactive shell, detach (network drop), and reconnect with forceRestart: false
    const cdCmd = os.platform() === 'win32'
      ? 'Set-Location child-dir; Write-Output "CD_DONE"\r'
      : 'cd child-dir && printf "CD_DONE\\n"\n';
    firstSocket.emit('message', JSON.stringify({ type: 'input', data: cdCmd }));
    await waitForOutput(firstSocket, (text) => text.includes('CD_DONE'));
    firstSocket.emit('close');

    const reconnectSocket = createFakeSocket();
    activeSocket = reconnectSocket;
    handleShellConnection(reconnectSocket as never, dependencies, { user: { id: 102 } } as never);
    reconnectSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: projectDir,
        forceRestart: false,
      }),
    );

    const pwdCmd2 = os.platform() === 'win32'
      ? 'Write-Output "PID2:$PID|CWD2:$((Get-Location).Path)"\r'
      : 'printf "PID2:%s|CWD2:%s\\n" "$$" "$PWD"\n';
    reconnectSocket.emit('message', JSON.stringify({ type: 'input', data: pwdCmd2 }));
    const out2 = await waitForOutput(reconnectSocket, (text) => text.includes(`CWD2:${realSubDir}`));
    const pid2Match = out2.match(/PID2:(\d+)\|/);
    assert.equal(pid2Match?.[1], pid1, 'ordinary reconnect must preserve the exact running shell PID');
    assert.ok(out2.includes(`CWD2:${realSubDir}`), 'ordinary reconnect must preserve manual cd working directory');

    // Explicit forceRestart spawns a new PID and restores the initial project directory
    const restartSocket = createFakeSocket();
    activeSocket = restartSocket;
    handleShellConnection(restartSocket as never, dependencies, { user: { id: 102 } } as never);
    restartSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: projectDir,
        forceRestart: true,
      }),
    );

    const pwdCmd3 = os.platform() === 'win32'
      ? 'Write-Output "PID3:$PID|CWD3:$((Get-Location).Path)"\r'
      : 'printf "PID3:%s|CWD3:%s\\n" "$$" "$PWD"\n';
    restartSocket.emit('message', JSON.stringify({ type: 'input', data: pwdCmd3 }));
    const out3 = await waitForOutput(restartSocket, (text) => text.includes(`CWD3:${realProjectDir}`));
    const pid3Match = out3.match(/PID3:(\d+)\|/);
    assert.ok(pid3Match?.[1] && pid3Match[1] !== pid1, 'forceRestart must spawn a fresh shell PID');
    assert.ok(out3.includes(`CWD3:${realProjectDir}`), 'forceRestart must reset cwd back to project root');

    // Normal shell exit emits structured exit frame
    restartSocket.emit('message', JSON.stringify({ type: 'input', data: 'exit\n' }));
    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const poll = () => {
        const hasExitFrame = restartSocket.frames.some((frame) => {
          const parsed = JSON.parse(frame) as { type: string; exitCode?: number };
          return parsed.type === 'exit' && typeof parsed.exitCode === 'number';
        });
        if (hasExitFrame) {
          resolve();
          return;
        }
        if (Date.now() - start > 5000) {
          reject(new Error('Timed out waiting for structured exit frame'));
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });
  } finally {
    if (activeSocket) {
      activeSocket.emit('message', JSON.stringify({ type: 'input', data: 'exit\n' }));
      activeSocket.emit('close');
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing or null projectPath is rejected outside command mode, and invalidated symlink cleanup kills only the owning principal PTY', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-nullpath-'));
  const realDir = path.join(root, 'real-workspace');
  const linkDir = path.join(root, 'symlink-workspace');
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, 'dir');

  const spawnedPtys: Array<{ user: number; pty: ReturnType<typeof createFakePty>; cwd?: string }> = [];
  let currentSpawningUser = 0;

  const dependencies = {
    resolveProviderSessionId: () => null,
    resolveCodexCli: () => ({ command: 'codex', prefixArgs: [] }),
    spawnPty: (_file: string, _args: string | string[], options?: { cwd?: string }) => {
      const fake = createFakePty();
      spawnedPtys.push({ user: currentSpawningUser, pty: fake, cwd: options?.cwd });
      return fake as never;
    },
  };

  try {
    // 1. Null, undefined, and empty projectPath must be rejected for interactive & agent modes
    for (const badPayload of [
      { type: 'init', mode: 'interactive' },
      { type: 'init', mode: 'interactive', projectPath: null },
      { type: 'init', mode: 'interactive', projectPath: '   ' },
      { type: 'init', mode: 'agent', provider: 'claude' },
      { type: 'init', mode: 'agent', provider: 'claude', projectPath: null },
    ]) {
      const sock = createFakeSocket();
      handleShellConnection(sock as never, dependencies, { user: { id: 501 } } as never);
      sock.emit('message', JSON.stringify(badPayload));
      const frames = sock.frames.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      assert.deepEqual(frames, [{ type: 'error', message: 'Invalid project path' }]);
    }
    assert.equal(spawnedPtys.length, 0);

    // 2. Command mode (e.g. ProviderLoginModal without a selected project) still falls back to process.cwd()
    currentSpawningUser = 501;
    const cmdSock = createFakeSocket();
    handleShellConnection(cmdSock as never, dependencies, { user: { id: 501 } } as never);
    cmdSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'command', projectPath: '', initialCommand: 'codex login' }),
    );
    assert.equal(spawnedPtys.length, 1);
    assert.equal(spawnedPtys[0]?.cwd, fs.realpathSync(process.cwd()));
    spawnedPtys[0]?.pty.emitExit();

    // 3. Spawn interactive PTYs for user 501 (via symlink) and user 502 (same directory)
    currentSpawningUser = 501;
    const user501Sock = createFakeSocket();
    handleShellConnection(user501Sock as never, dependencies, { user: { id: 501 } } as never);
    user501Sock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: linkDir }),
    );

    currentSpawningUser = 502;
    const user502Sock = createFakeSocket();
    handleShellConnection(user502Sock as never, dependencies, { user: { id: 502 } } as never);
    user502Sock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: realDir }),
    );

    const pty501 = spawnedPtys[1]!.pty;
    const pty502 = spawnedPtys[2]!.pty;
    assert.equal(pty501.killed, false);
    assert.equal(pty502.killed, false);

    // Remove the symlink + target directory; when user 501 reconnects via linkDir,
    // user 501's orphan PTY is killed immediately while user 502's session is untouched by user 501's request.
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(realDir, { recursive: true, force: true });

    const reconnect501 = createFakeSocket();
    handleShellConnection(reconnect501 as never, dependencies, { user: { id: 501 } } as never);
    reconnect501.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: linkDir }),
    );

    assert.equal(pty501.killed, true, 'owning principal orphan PTY must be killed even via symlink/tmp path');
    assert.equal(pty502.killed, false, 'another principal PTY must not be killed by user 501');
  } finally {
    for (const entry of spawnedPtys) {
      entry.pty.emitExit();
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('transient I/O or permission errors during directory validation do not kill a live PTY, unlike definitive ENOENT', (t) => {
  const warnMock = t.mock.method(console, 'warn', () => undefined);
  const errorMock = t.mock.method(console, 'error', () => undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-fs-faults-'));
  const projectDir = path.join(root, 'live-project');
  fs.mkdirSync(projectDir, { recursive: true });

  const livePty = createFakePty();
  let injectedErrorCode: string | null = null;

  const faultyFsOps = {
    statSync: ((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (
        injectedErrorCode &&
        injectedErrorCode !== 'SHELL_EIO' &&
        String(target).includes('live-project')
      ) {
        const err = Object.assign(new Error(`simulated ${injectedErrorCode}`), {
          code: injectedErrorCode,
        });
        throw err;
      }
      if (injectedErrorCode === 'SHELL_EIO' && String(target).includes('faulty-shell')) {
        const err = Object.assign(new Error('simulated shell EIO'), { code: 'EIO' });
        throw err;
      }
      return fs.statSync(target, options as never);
    }) as typeof fs.statSync,
    accessSync: fs.accessSync,
    realpathSync: fs.realpathSync,
  };

  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => livePty as never,
    fsOps: faultyFsOps,
  };

  const prevShell = process.env.SHELL;
  try {
    // Unexpected EIO while probing process.env.SHELL logs a warning and falls back cleanly
    if (os.platform() !== 'win32') {
      process.env.SHELL = '/tmp/faulty-shell';
      injectedErrorCode = 'SHELL_EIO';
    }
    const firstSock = createFakeSocket();
    handleShellConnection(firstSock as never, dependencies, { user: { id: 777 } } as never);
    firstSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );
    if (os.platform() !== 'win32') {
      assert.ok(
        warnMock.mock.calls.some((call) =>
          String(call.arguments[0]).includes('Unexpected filesystem error probing shell candidate'),
        ),
      );
    }
    injectedErrorCode = null;
    firstSock.emit('close');

    // 1. Transient EIO during reconnect reports temporary error and keeps livePty alive
    injectedErrorCode = 'EIO';
    const ioSock = createFakeSocket();
    handleShellConnection(ioSock as never, dependencies, { user: { id: 777 } } as never);
    ioSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );
    assert.equal(livePty.killed, false, 'transient EIO must never kill a live PTY');
    assert.ok(errorMock.mock.calls.length > 0);
    assert.deepEqual(
      ioSock.frames.map((f) => JSON.parse(f) as Record<string, unknown>),
      [{ type: 'error', message: 'Temporary filesystem error while checking project path' }],
    );

    // 2. Permission error EACCES reports permission error and keeps livePty alive
    injectedErrorCode = 'EACCES';
    const permSock = createFakeSocket();
    handleShellConnection(permSock as never, dependencies, { user: { id: 777 } } as never);
    permSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );
    assert.equal(livePty.killed, false, 'EACCES must not kill a live PTY');
    assert.deepEqual(
      permSock.frames.map((f) => JSON.parse(f) as Record<string, unknown>),
      [{ type: 'error', message: 'Permission denied for project path' }],
    );

    // 3. Once transient error clears, reconnecting reattaches to the surviving livePty!
    injectedErrorCode = null;
    const recoveredSock = createFakeSocket();
    handleShellConnection(recoveredSock as never, dependencies, { user: { id: 777 } } as never);
    recoveredSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );
    assert.equal(livePty.killed, false);
    assert.ok(
      recoveredSock.frames.some((f) => f.includes('[Reconnected to existing session]')),
      'must reattach to surviving PTY after transient filesystem fault recovers',
    );

    // 4. Definitive ENOENT cleans up the invalidated PTY
    injectedErrorCode = 'ENOENT';
    const missingSock = createFakeSocket();
    handleShellConnection(missingSock as never, dependencies, { user: { id: 777 } } as never);
    missingSock.emit(
      'message',
      JSON.stringify({ type: 'init', mode: 'interactive', projectPath: projectDir }),
    );
    assert.equal(livePty.killed, true, 'definitive ENOENT must clean up the invalidated PTY');
  } finally {
    if (prevShell === undefined) {
      delete process.env.SHELL;
    } else {
      process.env.SHELL = prevShell;
    }
    livePty.emitExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deleting a historical symlink alias leaves the PTY alive while the canonical directory exists, and mobile reconnect synchronizes PTY dimensions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-symlink-resize-'));
  const realDir = path.join(root, 'real-project-b');
  const symlinkDir = path.join(root, 'symlink-project-a');
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, symlinkDir, 'dir');

  const resizes: Array<[number, number]> = [];
  let initialDims: [number, number] | null = null;
  const fakePty = {
    ...createFakePty(),
    resize(cols: number, rows: number) {
      resizes.push([cols, rows]);
    },
  };

  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_file: string, _args: string | string[], options?: { cols?: number; rows?: number }) => {
      initialDims = [options?.cols ?? 0, options?.rows ?? 0];
      return fakePty as never;
    },
  };

  try {
    // 1. Desktop opens terminal via symlink A at 120 x 40
    const desktopSock = createFakeSocket();
    handleShellConnection(desktopSock as never, dependencies, { user: { id: 808 } } as never);
    desktopSock.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: symlinkDir,
        cols: 120,
        rows: 40,
      }),
    );
    assert.deepEqual(initialDims, [120, 40]);
    desktopSock.emit('close');

    // 2. Mobile reconnects via canonical directory B at 42 x 18 -> reuses PTY and resizes immediately!
    const mobileSock = createFakeSocket();
    handleShellConnection(mobileSock as never, dependencies, { user: { id: 808 } } as never);
    mobileSock.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: realDir,
        cols: 42,
        rows: 18,
      }),
    );
    assert.equal(fakePty.killed, false);
    assert.ok(
      mobileSock.frames.some((frame) => frame.includes('[Reconnected to existing session]')),
    );
    assert.deepEqual(resizes, [[42, 18]], 'reconnecting client dimensions must be applied to existing PTY');

    // 3. Delete symlink A while canonical realDir B still exists, then attempt to connect via deleted symlink A
    fs.rmSync(symlinkDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(realDir), true);

    const staleLinkSock = createFakeSocket();
    handleShellConnection(staleLinkSock as never, dependencies, { user: { id: 808 } } as never);
    staleLinkSock.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: symlinkDir,
        cols: 80,
        rows: 24,
      }),
    );
    assert.deepEqual(
      staleLinkSock.frames.map((raw) => JSON.parse(raw) as Record<string, unknown>),
      [{ type: 'error', message: 'Invalid project path' }],
    );
    assert.equal(
      fakePty.killed,
      false,
      'deleting a historical symlink alias must NOT kill a PTY whose canonical directory still exists',
    );

    // 4. Delete canonical realDir B as well -> attempting to connect now kills the orphan PTY
    fs.rmSync(realDir, { recursive: true, force: true });
    const goneRealSock = createFakeSocket();
    handleShellConnection(goneRealSock as never, dependencies, { user: { id: 808 } } as never);
    goneRealSock.emit(
      'message',
      JSON.stringify({
        type: 'init',
        mode: 'interactive',
        projectPath: realDir,
      }),
    );
    assert.equal(fakePty.killed, true, 'deleting the canonical directory must clean up the orphan PTY');
  } finally {
    fakePty.emitExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cold Codex discovery preserves queued terminal input and never launches a superseded or closed init', { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-codex-discovery-'));
  const previous = process.env.CODEX_CLI_PATH;
  const cli = path.join(root, 'fixture.cjs');
  const release = path.join(root, 'release');
  fs.writeFileSync(cli, `const fs=require('node:fs');const interval=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(interval);console.log('codex-cli 999.0.0');}},10)`);
  process.env.CODEX_CLI_PATH = cli;
  const spawned: string[] = [];
  const operations: (string | number[])[] = [];
  const ptys: ReturnType<typeof createFakePty>[] = [];
  const launch = deferredLaunch();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_file: string, args: string | string[]) => {
      spawned.push(String(args));
      const pty = createFakePty();
      pty.write = (input?: string) => { operations.push(input ?? ''); };
      pty.resize = (cols?: number, rows?: number) => { operations.push([cols!, rows!]); };
      ptys.push(pty);
      if (spawned.length === 2) launch.resolve();
      return pty as never;
    },
  };
  const attach = () => {
    const sock = createFakeSocket();
    handleShellConnection(sock as never, dependencies);
    return sock;
  };
  const init = (sock: ReturnType<typeof createFakeSocket>, sessionId: string, provider = 'codex') =>
    sock.emit('message', JSON.stringify({ type: 'init', mode: 'agent', projectPath: root, provider, sessionId }));
  try {
    const waiting = attach();
    init(waiting, 'awaiting');
    waiting.emit('message', JSON.stringify({type:'input',data:'first'}));
    waiting.emit('message', JSON.stringify({type:'resize',cols:88,rows:32}));
    waiting.emit('message', JSON.stringify({type:'input',data:'second'}));

    const stale = attach();
    init(stale, 'replaced');
    stale.emit('message', JSON.stringify({type:'input',data:'must-not-leak'}));
    init(stale, 'replacement', 'zcode');
    const closed = attach();
    init(closed, 'closed');
    closed.readyState = WebSocket.CLOSED;
    closed.emit('close');
    assert.equal(spawned.length, 1, 'only replacement may launch before the slow child completes');
    fs.writeFileSync(release, '');
    await launch.promise;
    // All identical selection waiters share the same resolved promise.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(spawned.length, 2);
    assert.deepEqual(operations, ['first', [88,32], 'second']);
    assert.match(spawned[0]!, /zcode/);
    assert.match(spawned[1]!, /fixture.cjs/);
  } finally {
    fs.writeFileSync(release,'');
    for (const pty of ptys) pty.emitExit();
    if (previous === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = previous;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
