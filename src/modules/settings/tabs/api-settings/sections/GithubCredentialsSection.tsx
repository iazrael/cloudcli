import { Eye, EyeOff, Github, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SettingsToggle from '@/modules/settings/SettingsToggle';
import { Button, Input } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { GithubCredentialItem } from '@/shared/types';

type GithubCredentialsSectionProps = {
  githubCredentials: GithubCredentialItem[];
  togglingGithubCredentialIds: string[];
  showNewGithubForm: boolean;
  showNewTokenPlainText: boolean;
  newGithubName: string;
  newGithubToken: string;
  newGithubDescription: string;
  onShowNewGithubFormChange: (value: boolean) => void;
  onNewGithubNameChange: (value: string) => void;
  onNewGithubTokenChange: (value: string) => void;
  onNewGithubDescriptionChange: (value: string) => void;
  onToggleNewTokenVisibility: () => void;
  onCreateGithubCredential: () => void;
  onCancelCreateGithubCredential: () => void;
  onToggleGithubCredential: (credentialId: string, isActive: boolean) => void;
  onDeleteGithubCredential: (credentialId: string) => void;
};

/** Rendered by CredentialsSettingsTab to list, create and delete stored GitHub credentials. */
export default function GithubCredentialsSection({
  githubCredentials,
  togglingGithubCredentialIds,
  showNewGithubForm,
  showNewTokenPlainText,
  newGithubName,
  newGithubToken,
  newGithubDescription,
  onShowNewGithubFormChange,
  onNewGithubNameChange,
  onNewGithubTokenChange,
  onNewGithubDescriptionChange,
  onToggleNewTokenVisibility,
  onCreateGithubCredential,
  onCancelCreateGithubCredential,
  onToggleGithubCredential,
  onDeleteGithubCredential,
}: GithubCredentialsSectionProps) {
  const { t } = useTranslation('settings');

  return (
    <div>
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Github className="h-5 w-5" />
          <h3 className="text-lg font-semibold">{t('apiKeys.github.title')}</h3>
        </div>
        <Button size="sm" onClick={() => onShowNewGithubFormChange(!showNewGithubForm)}>
          <Plus className="mr-1 h-4 w-4" />
          {t('apiKeys.github.addButton')}
        </Button>
      </div>

      <p className="mb-4 text-sm text-muted-foreground">{t('apiKeys.github.descriptionAlt')}</p>

      {showNewGithubForm && (
        <div className="mb-4 space-y-3 rounded-lg border bg-card p-4">
          <Input
            placeholder={t('apiKeys.github.form.namePlaceholder')}
            value={newGithubName}
            onChange={(event) => onNewGithubNameChange(event.target.value)}
          />

          <div className="relative">
            <Input
              type={showNewTokenPlainText ? 'text' : 'password'}
              placeholder={t('apiKeys.github.form.tokenPlaceholder')}
              value={newGithubToken}
              onChange={(event) => onNewGithubTokenChange(event.target.value)}
              className="pr-10"
            />
            <button
              type="button"
              onClick={onToggleNewTokenVisibility}
              aria-label={showNewTokenPlainText ? t('common:misc.hideToken') : t('common:misc.showToken')}
              className="absolute right-3 top-2.5 text-muted-foreground hover:text-foreground"
            >
              {showNewTokenPlainText ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>

          <Input
            placeholder={t('apiKeys.github.form.descriptionPlaceholder')}
            value={newGithubDescription}
            onChange={(event) => onNewGithubDescriptionChange(event.target.value)}
          />

          <div className="flex gap-2">
            <Button onClick={onCreateGithubCredential}>{t('apiKeys.github.form.addButton')}</Button>
            <Button variant="outline" onClick={onCancelCreateGithubCredential}>
              {t('apiKeys.github.form.cancelButton')}
            </Button>
          </div>

          <a
            href="https://github.com/settings/tokens"
            target="_blank"
            rel="noopener noreferrer"
            className="block text-xs text-primary hover:underline"
          >
            {t('apiKeys.github.form.howToCreate')}
          </a>
        </div>
      )}

      <div className="space-y-2">
        {githubCredentials.length === 0 ? (
          <p className="text-sm italic text-muted-foreground">{t('apiKeys.github.empty')}</p>
        ) : (
          githubCredentials.map((credential) => {
            // SQLite returns is_active as 0/1; coerce before passing to ARIA switch state.
            const isActive = Boolean(credential.is_active);
            const isToggling = togglingGithubCredentialIds.includes(String(credential.id));
            return (
              <div
                key={credential.id}
                className={cn(
                  'flex items-center justify-between gap-3 rounded-lg border p-3 transition-colors',
                  !isActive && 'bg-muted/30',
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className={cn('truncate font-medium', !isActive && 'text-muted-foreground')}>
                    {credential.credential_name}
                  </div>
                  {credential.description && (
                    <div className="text-xs text-muted-foreground">{credential.description}</div>
                  )}
                  <div className="mt-1 text-xs text-muted-foreground">
                    {t('apiKeys.github.added')} {new Date(credential.created_at).toLocaleDateString()}
                  </div>
                </div>
                <div className="flex flex-shrink-0 items-center gap-2">
                  {/* Show delete only after deactivation to avoid deleting active credentials, keeping the switch anchored right. */}
                  {!isActive && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={isToggling}
                      aria-label={t('common:buttons.delete')}
                      onClick={() => onDeleteGithubCredential(credential.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                  <SettingsToggle
                    checked={isActive}
                    disabled={isToggling}
                    onChange={() => onToggleGithubCredential(credential.id, isActive)}
                    ariaLabel={credential.credential_name}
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
