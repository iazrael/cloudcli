/**
 * Self-update contract served by `GET /api/system/update/status` and started
 * by `POST /api/system/update`.
 *
 * A git checkout supervised by PM2 updates itself: the server pulls the
 * branch's upstream (`pull` mode) or rebuilds past it (`rebuild` mode). An npm
 * runtime install with `CLOUDCLI_SOURCE_REPO` pointing at a source checkout
 * deploys from it instead (`deploy` mode): the runner hands the work to that
 * checkout's scripts/deploy.mjs. Every other install gets `supported: false`
 * and a reason, and the UI offers no update action.
 *
 * Field meaning depends on the offered mode. For `deploy` (the status of an
 * npm install): `branch`, `headCommit` and `dirtyFiles` describe the SOURCE
 * repository, `builtCommit` the running build, and the upstream/behind/ahead
 * counters and fetch metadata are all empty because nothing is compared to a
 * remote. For `pull`/`rebuild` (a git checkout): the fields keep the meanings
 * documented on each field below.
 */

/** Why this install cannot update itself; absent when it can. */
export type SystemUpdateUnsupportedReason =
  | 'platform'
  | 'not-configured'
  | 'repo-invalid'
  | 'not-pm2'
  | 'no-upstream';

/** One commit on the upstream branch that the local checkout does not have yet. */
export type SystemUpdateCommit = {
  hash: string;
  subject: string;
};

/**
 * Which update the server would run now: `pull` fast-forwards to the upstream
 * and rebuilds; `rebuild` only rebuilds, for a checkout whose HEAD moved past
 * the build the server is running (commits made on this machine); `deploy`
 * builds the configured source repository and swaps the npm runtime install.
 */
export type SystemUpdateMode = 'pull' | 'rebuild' | 'deploy';

/** Where a started update currently is. `restarting` lasts until the updater has confirmed the new server, or gone back. */
export type SystemUpdateJobState = 'running' | 'restarting' | 'succeeded' | 'failed';

/** The most recent update run of this installation, persisted across the restart it causes. */
export type SystemUpdateJob = {
  id: string;
  mode: SystemUpdateMode;
  state: SystemUpdateJobState;
  /** The step being run, for progress display (`fetch`, `install`, `build-client`, …). */
  step: string | null;
  startedAt: string;
  finishedAt: string | null;
  fromCommit: string;
  targetCommit: string | null;
  error: string | null;
  /** Last lines of the update log. */
  logTail: string[];
};

/** Everything the UI needs to decide whether to offer an update and how to label it. */
export type SystemUpdateStatus = {
  supported: boolean;
  reason: SystemUpdateUnsupportedReason | null;
  branch: string | null;
  /** The tracked remote branch, e.g. `myfork/main`. */
  upstream: string | null;
  headCommit: string | null;
  remoteCommit: string | null;
  /** Commit the running build was made from; null when the build predates build-info. */
  builtCommit: string | null;
  behind: number;
  ahead: number;
  /** Commits `pull` would bring in, newest first (capped). */
  commits: SystemUpdateCommit[];
  /** Tracked files with uncommitted changes; a dirty tree blocks updating. */
  dirtyFiles: string[];
  /** The update the server would run now, or null when there is nothing to do. */
  availableMode: SystemUpdateMode | null;
  /** Local and upstream both have commits the other lacks; a fast-forward is impossible. */
  diverged: boolean;
  lastFetchedAt: string | null;
  fetchError: string | null;
  /** Whether this install has a deployable source repository configured (`CLOUDCLI_SOURCE_REPO`); the UI keeps a standing deploy entry for such installs. */
  deployConfigured: boolean;
  /** Version the source repository would deploy, parsed from its package.json; null outside `deploy` mode. */
  repoVersion: string | null;
  job: SystemUpdateJob | null;
};

/** Why `POST /api/system/update` refused to start. */
export type SystemUpdateRefusal =
  | SystemUpdateUnsupportedReason
  | 'dirty'
  | 'diverged'
  | 'up-to-date'
  | 'already-running';
