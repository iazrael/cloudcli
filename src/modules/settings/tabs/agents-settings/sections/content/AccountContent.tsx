import { HelpCircle, LogIn } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import ProviderCliVersion from '@/modules/settings/tabs/agents-settings/sections/content/ProviderCliVersion';
import { api } from '@/shared/api';
import { Badge, Button, LLMProviderLogo } from '@/shared/ui';
import type { AgentProvider, ProviderAuthStatus as AuthStatus, ProviderAuthSubscriptionOverride } from '@/shared/types';

type AccountContentProps = {
  agent: AgentProvider;
  authStatus: AuthStatus;
  onLogin: () => void;
};

type AgentVisualConfig = {
  name: string;
  bgClass: string;
  borderClass: string;
  textClass: string;
  subtextClass: string;
  buttonClass: string;
  description?: string;
};

const agentConfig: Record<AgentProvider, AgentVisualConfig> = {
  claude: {
    name: 'Claude',
    bgClass: 'bg-blue-50 dark:bg-blue-900/20',
    borderClass: 'border-blue-200 dark:border-blue-800',
    textClass: 'text-blue-900 dark:text-blue-100',
    subtextClass: 'text-blue-700 dark:text-blue-300',
    buttonClass: 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800',
  },
  codex: {
    name: 'Codex',
    bgClass: 'bg-muted/50',
    borderClass: 'border-gray-300 dark:border-gray-600',
    textClass: 'text-gray-900 dark:text-gray-100',
    subtextClass: 'text-gray-700 dark:text-gray-300',
    buttonClass: 'bg-gray-800 hover:bg-gray-900 active:bg-gray-950 dark:bg-gray-700 dark:hover:bg-gray-600 dark:active:bg-gray-500',
  },
  opencode: {
    name: 'OpenCode',
    description: 'OpenCode CLI assistant',
    bgClass: 'bg-zinc-50 dark:bg-zinc-900/20',
    borderClass: 'border-zinc-200 dark:border-zinc-700',
    textClass: 'text-zinc-900 dark:text-zinc-100',
    subtextClass: 'text-zinc-700 dark:text-zinc-300',
    buttonClass: 'bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-950 dark:bg-zinc-700 dark:hover:bg-zinc-600',
  },
  zcode: {
    name: 'ZCode',
    description: 'Z.ai GLM coding agent',
    bgClass: 'bg-teal-50 dark:bg-teal-900/20',
    borderClass: 'border-teal-200 dark:border-teal-700',
    textClass: 'text-teal-900 dark:text-teal-100',
    subtextClass: 'text-teal-700 dark:text-teal-300',
    buttonClass: 'bg-teal-600 hover:bg-teal-700 active:bg-teal-800',
  },
  antigravity: {
    name: 'Antigravity',
    description: 'Google Antigravity coding agent',
    bgClass: 'bg-sky-50 dark:bg-sky-900/20',
    borderClass: 'border-sky-200 dark:border-sky-800',
    textClass: 'text-sky-900 dark:text-sky-100',
    subtextClass: 'text-sky-700 dark:text-sky-300',
    buttonClass: 'bg-sky-600 hover:bg-sky-700 active:bg-sky-800',
  },
};

type SubscriptionOverrideNoticeProps = {
  id: string;
  override: ProviderAuthSubscriptionOverride;
};

// Issue #568: Claude Code prefers ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN over
// the `claude /login` subscription and says nothing about it. Users who
// intentionally run via settings.json do not want a permanent warning banner,
// so the explanation stays collapsed behind a help icon next to the auth method
// and expands on click.
function SubscriptionOverrideNotice({ id, override }: SubscriptionOverrideNoticeProps) {
  const { t } = useTranslation('settings');
  const source = t(`agents.subscriptionOverride.source.${override.source}`);
  const description = override.subscriptionEmail
    ? t('agents.subscriptionOverride.descriptionWithEmail', {
      variable: override.variable,
      source,
      email: override.subscriptionEmail,
    })
    : t('agents.subscriptionOverride.description', { variable: override.variable, source });

  return (
    <div
      id={id}
      role="note"
      data-testid="provider-auth-subscription-override"
      className="rounded-md border border-border/70 bg-background/75 p-3 text-sm text-muted-foreground"
    >
      <div className="font-medium text-foreground">{t('agents.subscriptionOverride.title')}</div>
      <p className="mt-1">{description}</p>
      <p className="mt-1">{t(`agents.subscriptionOverride.fix.${override.source}`, { variable: override.variable })}</p>
    </div>
  );
}

type AccountDetails = { email?: string; plan?: string; expiresAt: number };

// Agent tabs share a status object until the next login check. A new check gets
// a separate entry even for two keychain accounts with no local email.
const detailsByStatus = new WeakMap<AuthStatus, AccountDetails>();
const requestsByStatus = new WeakMap<AuthStatus, Promise<AccountDetails | undefined>>();

function loadDetails(agent: AgentProvider, status: AuthStatus) {
  const pending = requestsByStatus.get(status);
  if (pending) return pending;
  const request = api.providers.accountDetails(agent).then(async response => {
    if (!response.ok) throw new Error('Account details unavailable');
    const { data } = await response.json();
    const valid = agent === 'codex' ? data?.plan && data.email === status.email : data?.email;
    if (!valid) {
      detailsByStatus.delete(status);
      return undefined;
    }
    const details: AccountDetails = {
      email: data.email,
      plan: agent === 'codex' ? data.plan : undefined,
      expiresAt: data.expiresAt ?? 0,
    };
    if (details.expiresAt) detailsByStatus.set(status, details);
    return details;
  }).finally(() => requestsByStatus.delete(status));
  requestsByStatus.set(status, request);
  return request;
}

/** Rendered by AgentCategoryContentSection for the "account" category to show sign-in state for one provider. */
export default function AccountContent(props: AccountContentProps) {
  const { agent, authStatus: status } = props;
  // A provider or login change must discard even an in-flight result from the previous account.
  const key = JSON.stringify([agent, status.loading, status.authenticated, status.email, status.method, status.antigravityAccount]);
  return <AccountPanel key={key} {...props} />;
}

function AccountPanel({ agent, authStatus, onLogin }: AccountContentProps) {
  const { t } = useTranslation('settings');
  const config = agentConfig[agent];
  const connected = !authStatus.loading && authStatus.authenticated;
  const observation = connected && agent === 'antigravity' ? authStatus.antigravityAccount : undefined;
  const expiresAt = observation?.tierExpiresAt ?? (observation?.state === 'verified' && observation.observedAt
    ? observation.observedAt + 24 * 60 * 60_000 : 0);
  // The page can remain open past the server's one-day plan lifetime.
  const [fresh, setFresh] = useState(() => expiresAt > Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setFresh(false), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  // Keep the last value visible while its replacement is being fetched.
  const [result, setResult] = useState<{ status: AuthStatus; value?: AccountDetails }>();
  const details = result?.status === authStatus ? result.value : detailsByStatus.get(authStatus);
  const codexLogin = agent === 'codex' && authStatus.method === 'credentials_file';
  const localEmail = codexLogin && !authStatus.email?.includes('@') ? null : authStatus.email;
  const lookup = connected && ((agent === 'antigravity' && !authStatus.email)
    || (codexLogin && Boolean(localEmail)));
  useEffect(() => {
    if (!lookup) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    const schedule = (value?: AccountDetails) => {
      if (!value?.expiresAt) return;
      // A device clock ahead of the server must not cause a tight refresh loop.
      timer = setTimeout(refresh, Math.max(60_000, value.expiresAt - Date.now()));
    };
    async function refresh() {
      try {
        const value = await loadDetails(agent, authStatus);
        if (!active) return;
        setResult({ status: authStatus, value });
        retries = 0;
        schedule(value);
      } catch {
        if (!active) return;
        console.warn('Could not load account details for', agent);
        detailsByStatus.delete(authStatus);
        setResult({ status: authStatus });
        if (retries < 2) {
          timer = setTimeout(refresh, ++retries * 30_000);
        }
      }
    }
    const cached = detailsByStatus.get(authStatus);
    if (cached && cached.expiresAt > Date.now()) schedule(cached);
    else void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [agent, lookup, authStatus]);

  // Tracks whether the user expanded the optional explanation for a bypassed subscription login.
  const [overrideDetailsOpen, setOverrideDetailsOpen] = useState(false);
  const overridePanelId = useId();
  const override = !authStatus.loading ? authStatus.subscriptionOverride : undefined;

  const email = localEmail || details?.email;
  const plan = fresh ? observation?.tier : details?.plan;

  const connectedStatusText = (() => {
    if (authStatus.method === 'api_key') {
      if (email === 'Configured via settings.json' || override?.source === 'settings_file') {
        return t('agents.authStatus.configFile');
      }
      if (email === 'Auth Token') {
        return t('agents.authStatus.authToken');
      }
      if (email === 'API Key Auth' || !email) {
        return t('agents.authStatus.apiKey');
      }
      return email;
    }
    if (authStatus.method === 'environment') {
      return t('agents.authStatus.environmentToken');
    }
    if (email || (agent !== 'antigravity' && agent !== 'codex')) {
      return t('agents.authStatus.loggedInAs', {
        email: email || t('agents.authStatus.authenticatedUser'),
      });
    }
    return null;
  })();

  return (
    <div className="space-y-6">
      <div className="mb-4 flex items-center gap-3">
        <LLMProviderLogo provider={agent} className="h-6 w-6" />
        <div>
          <h3 className="text-lg font-medium text-foreground">{config.name}</h3>
          <p className="text-sm text-muted-foreground">
            {t(`agents.account.${agent}.description`, {
              defaultValue: config.description || `${config.name} CLI assistant`,
            })}
          </p>
        </div>
      </div>

      <div className={`${config.bgClass} border ${config.borderClass} rounded-lg p-4`}>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className={`font-medium ${config.textClass}`}>
                {t('agents.connectionStatus')}
              </div>
              <div className={`mt-0.5 flex flex-wrap items-center gap-1 text-sm ${config.subtextClass}`}>
                {authStatus.loading ? (
                  <span>{t('agents.authStatus.checkingAuth')}</span>
                ) : authStatus.authenticated ? (
                  <>
                    {connectedStatusText && <span>{connectedStatusText}</span>}
                    {override && (
                      <button
                        type="button"
                        data-testid="provider-auth-subscription-override-toggle"
                        aria-expanded={overrideDetailsOpen}
                        aria-controls={overridePanelId}
                        aria-label={t('agents.subscriptionOverride.toggleLabel')}
                        title={t('agents.subscriptionOverride.title')}
                        onClick={() => setOverrideDetailsOpen(open => !open)}
                        className="-my-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full opacity-75 transition-colors hover:bg-black/5 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:hover:bg-white/10"
                      >
                        <HelpCircle className="h-4 w-4" aria-hidden="true" />
                      </button>
                    )}
                  </>
                ) : (
                  <span>{t('agents.authStatus.notConnected')}</span>
                )}
              </div>
            </div>
            <div>
              {authStatus.loading ? (
                <Badge variant="secondary" className="bg-muted">
                  {t('agents.authStatus.checking')}
                </Badge>
              ) : authStatus.authenticated ? (
                <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                  {t('agents.authStatus.connected')}
                </Badge>
              ) : (
                <Badge variant="secondary" className="bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300">
                  {t('agents.authStatus.disconnected')}
                </Badge>
              )}
            </div>
          </div>

          {override && overrideDetailsOpen && (
            <SubscriptionOverrideNotice id={overridePanelId} override={override} />
          )}

          {plan && (
            <div className="flex items-center justify-between gap-3">
              <span className={`font-medium ${config.textClass}`}>
                {t('agents.authStatus.currentPlan')}
              </span>
              <Badge variant="secondary" className="min-w-0 break-all" data-testid={`${agent}-account-tier`}>
                {plan}
              </Badge>
            </div>
          )}

          <ProviderCliVersion
            key={agent}
            agent={agent}
            installedVersion={authStatus.installedVersion ?? null}
            textClass={config.textClass}
            subtextClass={config.subtextClass}
          />

          {authStatus.method !== 'api_key' && (
            <div className="border-t border-border/50 pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className={`font-medium ${config.textClass}`}>
                    {authStatus.authenticated ? t('agents.login.reAuthenticate') : t('agents.login.title')}
                  </div>
                  <div className={`text-sm ${config.subtextClass}`}>
                    {authStatus.authenticated
                      ? t('agents.login.reAuthDescription')
                      : t('agents.login.description', { agent: config.name })}
                  </div>
                </div>
                <Button
                  onClick={onLogin}
                  className={`${config.buttonClass} text-white`}
                  size="sm"
                >
                  <LogIn className="mr-2 h-4 w-4" />
                  {authStatus.authenticated ? t('agents.login.reLoginButton') : t('agents.login.button')}
                </Button>
              </div>
            </div>
          )}

          {authStatus.error && (
            <div className="border-t border-border/50 pt-4">
              <div className="text-sm text-red-600 dark:text-red-400">
                {t('agents.error', { error: authStatus.error })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
