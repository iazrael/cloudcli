/** Shared cross-boundary wire contract; transport views re-export these aliases. */
/** One selectable model in a provider's model menu, including its optional reasoning-effort choices. */
export type ProviderModelOption = {
  value: string;
  label: string;
  group?: string;
  description?: string;
  recordId?: number;
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * The full model catalog for one provider: every option plus the value used when the user has not chosen one.
 * `EFFORT_LEVELS` lists, weakest first, the reasoning-effort levels a custom model may declare in the model
 * library; the server derives it from the provider, not from the options, and it is empty without effort support.
 * `CUSTOM_MODELS_ONLY` is the user's "use only my models" flag: while it is on and a custom model exists, the
 * server lists only custom models and the first is `DEFAULT`. Older servers omit it, which means off.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  EFFORT_LEVELS?: string[];
  CUSTOM_MODELS_ONLY?: boolean;
};

// ---------------------------

//----------------- PROVIDER AUTHENTICATION ------------

/** Reported by the server when an ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN is taking precedence over a still-valid `claude /login` subscription, so every request is billed pay-as-you-go to the key; says which variable won, where it was found (the fix differs: restart after unsetting a process env var, or edit the `env` block of ~/.claude/settings.json) and the bypassed account's email when the credentials file records one. Rendered as a warning by the settings account view. */
export type ProviderAuthSubscriptionOverride = {
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  source: 'process_env' | 'settings_file';
  subscriptionEmail: string | null;
};

// ---------------------------

//----------------- EXECUTION ORCHESTRATION ------------

/** Lifecycle state of a unified execution task. */
export type ExecutionTaskState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
