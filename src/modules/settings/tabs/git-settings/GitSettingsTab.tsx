import { Check, RotateCcw, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useGitSettings } from '@/modules/settings/hooks/useGitSettings';
import { Button, Input } from '@/shared/ui';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsSection from '@/modules/settings/SettingsSection';

/** Rendered by Settings for the "git" tab, configuring the commit identity and git preferences. */
export default function GitSettingsTab() {
  const { t } = useTranslation('settings');
  const {
    gitName,
    setGitName,
    gitEmail,
    setGitEmail,
    isLoading,
    isSaving,
    saveStatus,
    errorMessage,
    saveGitConfig,
    canManageGlobal,
    globalBackup,
    isApplying,
    isRestoring,
    applyGlobal,
    restoreGlobal,
  } = useGitSettings();

  return (
    <div className="space-y-8">
      <SettingsSection
        title={t('git.title')}
        description={t('git.description')}
      >
        <SettingsCard className="p-4">
          <div className="space-y-4">
            <div>
              <label htmlFor="settings-git-name" className="mb-2 block text-sm font-medium text-foreground">
                {t('git.name.label')}
              </label>
              <Input
                id="settings-git-name"
                type="text"
                value={gitName}
                onChange={(event) => setGitName(event.target.value)}
                placeholder="John Doe"
                disabled={isLoading}
                className="w-full"
              />
              <p className="mt-1 text-xs text-muted-foreground">{t('git.name.help')}</p>
            </div>

            <div>
              <label htmlFor="settings-git-email" className="mb-2 block text-sm font-medium text-foreground">
                {t('git.email.label')}
              </label>
              <Input
                id="settings-git-email"
                type="email"
                value={gitEmail}
                onChange={(event) => setGitEmail(event.target.value)}
                placeholder="john@example.com"
                disabled={isLoading}
                className="w-full"
              />
              <p className="mt-1 text-xs text-muted-foreground">{t('git.email.help')}</p>
            </div>

            <div className="flex items-center gap-2">
              <Button
                onClick={saveGitConfig}
                disabled={isSaving || !gitName.trim() || !gitEmail.trim()}
              >
                {isSaving ? t('git.actions.saving') : t('git.actions.save')}
              </Button>

              {saveStatus === 'success' && (
                <div className="flex items-center gap-2 text-sm text-green-600 dark:text-green-400">
                  <Check className="h-4 w-4" />
                  {t('git.status.success')}
                </div>
              )}

              {saveStatus === 'error' && (
                <p role="alert" className="text-sm text-destructive">
                  {errorMessage || t('git.status.error')}
                </p>
              )}
            </div>

            {canManageGlobal && (
              <div className="rounded-lg border border-border/70 bg-muted/30 p-3">
                <p className="text-xs text-muted-foreground">{t('git.global.description')}</p>
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void applyGlobal()}
                    disabled={isApplying || isRestoring || isLoading || !gitName.trim() || !gitEmail.trim()}
                  >
                    <Upload className="h-4 w-4" />
                    {isApplying ? t('git.global.applying') : t('git.global.apply')}
                  </Button>
                  {globalBackup && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void restoreGlobal()}
                      disabled={isApplying || isRestoring}
                    >
                      <RotateCcw className="h-4 w-4" />
                      {isRestoring ? t('git.global.restoring') : t('git.global.restore')}
                    </Button>
                  )}
                </div>
                {globalBackup ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {t('git.global.backupHint', {
                      name: globalBackup.gitName || t('git.global.backupEmpty'),
                      email: globalBackup.gitEmail || t('git.global.backupEmpty'),
                      time: new Date(globalBackup.savedAt).toLocaleString(),
                    })}
                  </p>
                ) : (
                  <p className="mt-2 text-xs text-muted-foreground">{t('git.global.noBackupHint')}</p>
                )}
              </div>
            )}
          </div>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
