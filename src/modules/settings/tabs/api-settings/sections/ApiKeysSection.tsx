import { ExternalLink, Key, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SettingsToggle from '@/modules/settings/SettingsToggle';
import { Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { ApiKeyItem } from '@/shared/types';

type ApiKeysSectionProps = {
  apiKeys: ApiKeyItem[];
  togglingApiKeyIds: string[];
  showNewKeyForm: boolean;
  newKeyName: string;
  onShowNewKeyFormChange: (value: boolean) => void;
  onNewKeyNameChange: (value: string) => void;
  onCreateApiKey: () => void;
  onCancelCreateApiKey: () => void;
  onToggleApiKey: (keyId: string, isActive: boolean) => void;
  onDeleteApiKey: (keyId: string) => void;
};

/** Rendered by CredentialsSettingsTab to list, create and revoke CloudCLI API keys. */
export default function ApiKeysSection({
  apiKeys,
  togglingApiKeyIds,
  showNewKeyForm,
  newKeyName,
  onShowNewKeyFormChange,
  onNewKeyNameChange,
  onCreateApiKey,
  onCancelCreateApiKey,
  onToggleApiKey,
  onDeleteApiKey,
}: ApiKeysSectionProps) {
  const { t } = useTranslation('settings');

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Key className="h-5 w-5" />
          <h3 className="text-lg font-semibold">{t('apiKeys.title')}</h3>
        </div>
        <Button size="sm" onClick={() => onShowNewKeyFormChange(!showNewKeyForm)}>
          <Plus className="mr-1 h-4 w-4" />
          {t('apiKeys.newButton')}
        </Button>
      </div>

      <div className="mb-4">
        <p className="mb-2 text-sm text-muted-foreground">{t('apiKeys.description')}</p>
        <a
          href="/api-docs.html"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-sm text-primary hover:underline"
        >
          {t('apiKeys.apiDocsLink')}
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      {showNewKeyForm && (
        <div className="mb-4 rounded-lg border bg-card p-4">
          <Input
            placeholder={t('apiKeys.form.placeholder')}
            value={newKeyName}
            onChange={(event) => onNewKeyNameChange(event.target.value)}
            className="mb-2"
          />
          <div className="flex gap-2">
            <Button onClick={onCreateApiKey}>{t('apiKeys.form.createButton')}</Button>
            <Button variant="outline" onClick={onCancelCreateApiKey}>
              {t('apiKeys.form.cancelButton')}
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        {apiKeys.length === 0 ? (
          <p className="text-sm italic text-muted-foreground">{t('apiKeys.empty')}</p>
        ) : (
          apiKeys.map((key) => {
            // SQLite returns is_active as 0/1; coerce before passing to ARIA switch state.
            const isActive = Boolean(key.is_active);
            const isToggling = togglingApiKeyIds.includes(String(key.id));
            return (
              <div
                key={key.id}
                className={cn(
                  'flex items-center justify-between gap-3 rounded-lg border p-3 transition-colors',
                  !isActive && 'bg-muted/30',
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className={cn('truncate font-medium', !isActive && 'text-muted-foreground')}>
                    {key.key_name}
                  </div>
                  <code className="break-all text-xs text-muted-foreground">{key.api_key}</code>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t('apiKeys.list.created')} {new Date(key.created_at).toLocaleDateString()}
                    {key.last_used
                      ? ` - ${t('apiKeys.list.lastUsed')} ${new Date(key.last_used).toLocaleDateString()}`
                      : ''}
                  </div>
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                  {/* Show delete only after deactivation to avoid deleting active keys, keeping the switch anchored right. */}
                  {!isActive && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isToggling}
                      aria-label={t('common:buttons.delete')}
                      onClick={() => onDeleteApiKey(key.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                  <SettingsToggle
                    checked={isActive}
                    disabled={isToggling}
                    onChange={() => onToggleApiKey(key.id, isActive)}
                    ariaLabel={key.key_name}
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
