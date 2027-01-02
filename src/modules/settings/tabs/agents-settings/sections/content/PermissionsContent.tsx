import { useState } from 'react';
import { AlertTriangle, Plus, Shield, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import ClaudeSettingsFileRules from '@/modules/settings/tabs/agents-settings/sections/content/ClaudeSettingsFileRules';
import { Button, Input, PermissionModePicker } from '@/shared/ui';
import type { AntigravityPermissionMode, CodexPermissionMode, PermissionMode, SessionScopedPermissionMode } from '@/shared/types';

const CLAUDE_PERMISSION_MODES: readonly PermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];
const ANTIGRAVITY_PERMISSION_MODES: readonly AntigravityPermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];
const CODEX_PERMISSION_MODES: readonly CodexPermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const STANDARD_FOUR_MODES: readonly SessionScopedPermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];

const COMMON_CLAUDE_TOOLS = [
  'Bash(git log:*)',
  'Bash(git diff:*)',
  'Bash(git status:*)',
  'Write',
  'Read',
  'Edit',
  'Glob',
  'Grep',
  'MultiEdit',
  // The CLI still resolves a saved legacy `Task` rule to `Agent`.
  'Agent',
  'TodoWrite',
  'TodoRead',
  'WebFetch',
  'WebSearch',
];

/** A saved legacy `Task` rule is the `Agent` rule: the CLI resolves one to the other. */
const LEGACY_TOOL_ALIASES: Record<string, string> = { Agent: 'Task' };

const addUnique = (items: string[], value: string): string[] => {
  const normalizedValue = value.trim();
  if (!normalizedValue || items.includes(normalizedValue)) {
    return items;
  }

  return [...items, normalizedValue];
};

const removeValue = (items: string[], value: string): string[] => (
  items.filter((item) => item !== value)
);

type ClaudePermissionsProps = {
  agent: 'claude';
  permissionMode: PermissionMode;
  onPermissionModeChange: (value: PermissionMode) => void;
  allowedTools: string[];
  onAllowedToolsChange: (value: string[]) => void;
  disallowedTools: string[];
  onDisallowedToolsChange: (value: string[]) => void;
};

function ClaudePermissions({
  permissionMode,
  onPermissionModeChange,
  allowedTools,
  onAllowedToolsChange,
  disallowedTools,
  onDisallowedToolsChange,
}: Omit<ClaudePermissionsProps, 'agent'>) {
  const { t } = useTranslation('settings');
  const [newAllowedTool, setNewAllowedTool] = useState('');
  const [newDisallowedTool, setNewDisallowedTool] = useState('');

  const isPresetAdded = (tool: string): boolean =>
    allowedTools.includes(tool) || (LEGACY_TOOL_ALIASES[tool] !== undefined && allowedTools.includes(LEGACY_TOOL_ALIASES[tool]));

  const handleAddAllowedTool = (tool: string) => {
    const updated = addUnique(allowedTools, tool);
    if (updated.length === allowedTools.length) {
      return;
    }

    onAllowedToolsChange(updated);
    setNewAllowedTool('');
  };

  const handleAddDisallowedTool = (tool: string) => {
    const updated = addUnique(disallowedTools, tool);
    if (updated.length === disallowedTools.length) {
      return;
    }

    onDisallowedToolsChange(updated);
    setNewDisallowedTool('');
  };

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Shield className="h-5 w-5 text-green-500" />
          <h3 className="text-lg font-medium text-foreground">{t('permissions.claude.permissionMode')}</h3>
        </div>
        <p className="text-sm text-muted-foreground">{t('permissions.claude.description')}</p>

        <PermissionModePicker
          value={permissionMode}
          modes={CLAUDE_PERMISSION_MODES}
          ariaLabel={t('permissions.claude.permissionMode')}
          heading={t('permissions.claude.permissionMode')}
          onChange={onPermissionModeChange}
          getLabel={(mode) => t(`permissions.claude.modes.${mode}.title`)}
          getDescription={(mode) => t(`permissions.claude.modes.${mode}.description`)}
        />

        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            {t('permissions.claude.technicalDetails')}
          </summary>
          <div className="mt-2 space-y-2 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            <p><strong>{t('permissions.claude.modes.default.title')}:</strong> {t('permissions.claude.technicalInfo.default')}</p>
            <p><strong>{t('permissions.claude.modes.auto.title')}:</strong> {t('permissions.claude.technicalInfo.auto')}</p>
            <p><strong>{t('permissions.claude.modes.acceptEdits.title')}:</strong> {t('permissions.claude.technicalInfo.acceptEdits')}</p>
            <p><strong>{t('permissions.claude.modes.bypassPermissions.title')}:</strong> {t('permissions.claude.technicalInfo.bypassPermissions')}</p>
            <p><strong>{t('permissions.claude.modes.plan.title')}:</strong> {t('permissions.claude.technicalInfo.plan')}</p>
            <p className="text-xs opacity-75">{t('permissions.claude.technicalInfo.overrideNote')}</p>
          </div>
        </details>
      </div>

      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Shield className="h-5 w-5 text-green-500" />
          <h3 className="text-lg font-medium text-foreground">{t('permissions.allowedTools.title')}</h3>
        </div>
        <p className="text-sm text-muted-foreground">{t('permissions.allowedTools.description')}</p>

        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={newAllowedTool}
            onChange={(event) => setNewAllowedTool(event.target.value)}
            placeholder={t('permissions.allowedTools.placeholder')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                handleAddAllowedTool(newAllowedTool);
              }
            }}
            className="h-10 flex-1"
          />
          <Button
            onClick={() => handleAddAllowedTool(newAllowedTool)}
            disabled={!newAllowedTool.trim()}
            size="sm"
            className="h-10 px-4"
          >
            <Plus className="mr-2 h-4 w-4 sm:mr-0" />
            <span className="sm:hidden">{t('permissions.actions.add')}</span>
          </Button>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium text-muted-foreground">
            {t('permissions.allowedTools.quickAdd')}
          </p>
          <div className="flex flex-wrap gap-2">
            {COMMON_CLAUDE_TOOLS.map((tool) => (
              <Button
                key={tool}
                variant="outline"
                size="sm"
                onClick={() => handleAddAllowedTool(tool)}
                disabled={isPresetAdded(tool)}
                className="h-8 text-xs"
              >
                {tool}
              </Button>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          {allowedTools.map((tool) => (
            <div key={tool} className="flex items-center justify-between rounded-lg border border-green-200 bg-green-50 p-3 dark:border-green-800 dark:bg-green-900/20">
              <span className="font-mono text-sm text-green-800 dark:text-green-200">{tool}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onAllowedToolsChange(removeValue(allowedTools, tool))}
                className="text-green-600 hover:text-green-700"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}
          {allowedTools.length === 0 && (
            <div className="py-6 text-center text-muted-foreground">
              {t('permissions.allowedTools.empty')}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <AlertTriangle className="h-5 w-5 text-red-500" />
          <h3 className="text-lg font-medium text-foreground">{t('permissions.blockedTools.title')}</h3>
        </div>
        <p className="text-sm text-muted-foreground">{t('permissions.blockedTools.description')}</p>

        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={newDisallowedTool}
            onChange={(event) => setNewDisallowedTool(event.target.value)}
            placeholder={t('permissions.blockedTools.placeholder')}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                handleAddDisallowedTool(newDisallowedTool);
              }
            }}
            className="h-10 flex-1"
          />
          <Button
            onClick={() => handleAddDisallowedTool(newDisallowedTool)}
            disabled={!newDisallowedTool.trim()}
            size="sm"
            className="h-10 px-4"
          >
            <Plus className="mr-2 h-4 w-4 sm:mr-0" />
            <span className="sm:hidden">{t('permissions.actions.add')}</span>
          </Button>
        </div>

        <div className="space-y-2">
          {disallowedTools.map((tool) => (
            <div key={tool} className="flex items-center justify-between rounded-lg border border-red-200 bg-red-50 p-3 dark:border-red-800 dark:bg-red-900/20">
              <span className="font-mono text-sm text-red-800 dark:text-red-200">{tool}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onDisallowedToolsChange(removeValue(disallowedTools, tool))}
                className="text-red-600 hover:text-red-700"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}
          {disallowedTools.length === 0 && (
            <div className="py-6 text-center text-muted-foreground">
              {t('permissions.blockedTools.empty')}
            </div>
          )}
        </div>
      </div>

      <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 dark:border-blue-800 dark:bg-blue-900/20">
        <h4 className="mb-2 font-medium text-blue-900 dark:text-blue-100">
          {t('permissions.toolExamples.title')}
        </h4>
        <ul className="space-y-1 text-sm text-blue-800 dark:text-blue-200">
          <li><code className="rounded bg-blue-100 px-1 dark:bg-blue-800">"Bash(git log:*)"</code> {t('permissions.toolExamples.bashGitLog')}</li>
          <li><code className="rounded bg-blue-100 px-1 dark:bg-blue-800">"Bash(git diff:*)"</code> {t('permissions.toolExamples.bashGitDiff')}</li>
          <li><code className="rounded bg-blue-100 px-1 dark:bg-blue-800">"Write"</code> {t('permissions.toolExamples.write')}</li>
          <li><code className="rounded bg-blue-100 px-1 dark:bg-blue-800">"Bash(rm:*)"</code> {t('permissions.toolExamples.bashRm')}</li>
        </ul>
      </div>

      {/* Below the examples, so they stay next to the two inputs whose syntax they explain. */}
      <ClaudeSettingsFileRules />

    </div>
  );
}

type ModePermissionsProps<Agent extends string, Mode extends PermissionMode> = {
  agent: Agent;
  permissionMode: Mode;
  onPermissionModeChange: (value: Mode) => void;
};

type StandardAgent = 'zcode' | 'opencode';
type PermissionsContentProps =
  | ClaudePermissionsProps
  | ModePermissionsProps<'antigravity', AntigravityPermissionMode>
  | ModePermissionsProps<'codex', CodexPermissionMode>
  | ModePermissionsProps<StandardAgent, SessionScopedPermissionMode>;

// These providers configure a mode, not Claude-style per-tool lists.
// Both the picker and the explanatory rows follow the provider's actual modes.
function ModePermissions<Mode extends PermissionMode>({
  agent, permissionMode, onPermissionModeChange, modes,
}: ModePermissionsProps<StandardAgent | 'codex' | 'antigravity', Mode> & { modes: readonly Mode[] }) {
  const { t } = useTranslation('settings');
  const prefix = `permissions.${agent}`;
  const heading = t(`${prefix}.permissionMode`);
  const label = (mode: Mode) => t(`${prefix}.modes.${mode}.title`);

  return (
    <div className="space-y-6">
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Shield className="h-5 w-5 text-green-500" />
          <h3 className="text-lg font-medium text-foreground">{heading}</h3>
        </div>
        <p className="text-sm text-muted-foreground">{t(`${prefix}.description`)}</p>

        <PermissionModePicker
          value={permissionMode}
          modes={modes}
          ariaLabel={heading}
          heading={heading}
          onChange={onPermissionModeChange}
          getLabel={label}
          getDescription={(mode) => t(`${prefix}.modes.${mode}.description`)}
        />

        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            {t(`${prefix}.technicalDetails`)}
          </summary>
          <div className="mt-2 space-y-2 rounded-lg bg-muted/50 p-3 text-xs text-muted-foreground">
            {modes.map((mode) => (
              <p key={mode}><strong>{label(mode)}:</strong> {t(`${prefix}.technicalInfo.${mode}`)}</p>
            ))}
            {agent !== 'antigravity' && (
              <p className="text-xs opacity-75">{t(`${prefix}.technicalInfo.overrideNote`)}</p>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

/** Rendered by AgentCategoryContentSection for the active provider's permissions. */
export default function PermissionsContent(props: PermissionsContentProps) {
  if (props.agent === 'claude') return <ClaudePermissions {...props} />;
  // Switching providers must also close any open mode picker or technical details.
  if (props.agent === 'antigravity') {
    return <ModePermissions key={props.agent} {...props} modes={ANTIGRAVITY_PERMISSION_MODES} />;
  }
  if (props.agent === 'codex') {
    return <ModePermissions key={props.agent} {...props} modes={CODEX_PERMISSION_MODES} />;
  }
  return <ModePermissions key={props.agent} {...props} modes={STANDARD_FOUR_MODES} />;
}
