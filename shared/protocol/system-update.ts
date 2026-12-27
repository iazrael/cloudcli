/**
 * Self-update contract served by `GET /api/system/update/status` and started
 * by `POST /api/system/update`.
 *
 * Two independent dimensions describe every update plan:
 * - `installStrategy` — how this installation updates on disk:
 *   - `'git-checkout'`: in-place build inside a PM2-supervised git checkout.
 *   - `'fixed-runtime'`: build & pack a configured source checkout
 *     (`CLOUDCLI_SOURCE_REPO`) and atomically swap `~/.cloudcli/runtime`.
 * - `versionSource` — where the target code comes from:
 *   - `'upstream'`: fast-forward from the tracked remote branch (`pull`).
 *   - `'local-head'`: build the local HEAD commit (`rebuild` or `deploy`).
 *
 * The backend planner resolves eligibility, refusal codes (`blockReason`),
 * start availability (`canStart`), and repository diagnostics (`statusError`)
 * once so the UI renders the plan without duplicating policy checks.
 */

/** How the running installation updates its files on disk. */
export type SystemUpdateInstallStrategy = 'git-checkout' | 'fixed-runtime' | 'npm-global';

/** Where the planned update obtains its target commit. */
export type SystemUpdateVersionSource = 'upstream' | 'local-head' | 'npm';

/** Why this install cannot update itself; absent when it can. */
export type SystemUpdateUnsupportedReason =
  | 'platform'
  | 'not-configured'
  | 'repo-invalid'
  | 'not-pm2'
  | 'registry-unavailable'
  | 'no-upstream';

/** One commit on the upstream branch that the local checkout does not have yet. */
export type SystemUpdateCommit = {
  hash: string;
  subject: string;
};

/**
 * Public action shorthand derived from `(installStrategy, versionSource)`:
 * - `pull`: `git-checkout` + `upstream`
 * - `rebuild`: `git-checkout` + `local-head`
 * - `npm`: install a pinned stable release into a fixed runtime or global npm directory.
 * - `deploy`: `fixed-runtime` + `local-head`
 */
export type SystemUpdateMode = 'pull' | 'rebuild' | 'deploy' | 'npm';

/** Where a started update currently is. `restarting` lasts until the updater has confirmed the new server, or gone back. */
export type SystemUpdateJobState = 'running' | 'restarting' | 'succeeded' | 'failed';

/** The most recent update run of this installation, persisted across the restart it causes. */
export type SystemUpdateJob = {
  id: string;
  mode: SystemUpdateMode;
  installStrategy: SystemUpdateInstallStrategy;
  state: SystemUpdateJobState;
  /** The step being run, for progress display (`fetch`, `install`, `build`, `stage-install`, `cutover`, …). */
  step: string | null;
  startedAt: string;
  finishedAt: string | null;
  fromCommit: string;
  targetCommit: string | null;
  /** Exact npm version approved by the user. */
  targetVersion?: string;
  error: string | null;
  /** Last lines of the update log. */
  logTail: string[];
};

/** Everything the UI needs to render the backend's update plan without re-deriving rules. */
export type SystemUpdateStatus = {
  supported: boolean;
  reason: SystemUpdateUnsupportedReason | null;
  /** Installation strategy of this server; null on managed platform hosts. */
  installStrategy: SystemUpdateInstallStrategy | null;
  /** Target version source when an update is available, else null. */
  versionSource: SystemUpdateVersionSource | null;
  /** Whether `POST /api/system/update` is allowed right now according to the backend plan. */
  canStart: boolean;
  /** Why starting is currently blocked (`reason`, `'dirty'`, `'diverged'`, `'up-to-date'`, `'already-running'`), or null when `canStart` is true. */
  blockReason: SystemUpdateRefusal | null;
  /** Concrete diagnostic message when probing the installation or source repository failed (e.g. git stderr or missing files). */
  statusError: string | null;
  branch: string | null;
  /** The tracked remote branch, e.g. `myfork/main`; null for `fixed-runtime`. */
  upstream: string | null;
  headCommit: string | null;
  remoteCommit: string | null;
  /** Commit the running build was made from; null when the build predates build-info. */
  builtCommit: string | null;
  /** Commits the available update would bring: upstream ahead for `pull`, source repository ahead of the running build for `deploy`; 0 otherwise. */
  behind: number;
  ahead: number;
  /**
   * Commits the available update would bring, newest first (capped). Empty on
   * rollback, without build-info, or when `builtCommit` is absent from the
   * source repository's history (re-clone, registry build) — the update itself
   * only needs the commit difference, not the listing.
   */
  commits: SystemUpdateCommit[];
  /** Tracked files with uncommitted changes (blocks `git-checkout`, warns on `fixed-runtime`). */
  dirtyFiles: string[];
  /** The update action the server would run now, or null when nothing is queued to ship. */
  availableMode: SystemUpdateMode | null;
  /** Local and upstream both have commits the other lacks; a fast-forward is impossible. */
  diverged: boolean;
  lastFetchedAt: string | null;
  fetchError: string | null;
  /** Whether this install has `CLOUDCLI_SOURCE_REPO` configured; the UI keeps a standing deploy entry for such installs even when invalid or up to date. */
  deployConfigured: boolean;
  /** Version the source repository would deploy, parsed from its package.json; null outside `fixed-runtime`. */
  repoVersion: string | null;
  /** Web URL comparing the running build with the deploy target on the source repository's GitHub host; absent for other hosts or when the deploy lists no commits. */
  compareUrl?: string;
  /** Published stable version, independent of GitHub release timing. */
  npmVersion?: string;
  /** Manual instructions are specific to the detected installation. */
  manualInstall?: 'npm' | 'npx';
  job: SystemUpdateJob | null;
};

/** Why `POST /api/system/update` refused to start. */
export type SystemUpdateRefusal =
  | SystemUpdateUnsupportedReason
  | 'dirty'
  | 'diverged'
  | 'target-changed'
  | 'up-to-date'
  | 'already-running';
