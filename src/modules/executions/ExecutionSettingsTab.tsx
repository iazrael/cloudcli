import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { ExecutionSettings, SettingsProject } from '@/shared/types';

type ExecutionSettingsTabProps = {
  projects?: SettingsProject[];
};

/** Used by Settings to configure unified execution orchestration boundaries and concurrency. */
export function ExecutionSettingsTab({ projects = [] }: ExecutionSettingsTabProps) {
  // Persisted orchestration settings loaded from `/api/settings/execution`.
  const [settings, setSettings] = useState<ExecutionSettings | null>(null);
  // Status notice shown after saving or failing to load orchestration settings.
  const [notice, setNotice] = useState<string | null>(null);
  // Disables controls while a PUT request is in flight.
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const response = await api.executions.settings();
        if (!response.ok) throw new Error('无法加载编排设置');
        setSettings(await response.json() as ExecutionSettings);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '加载失败');
      }
    })();
  }, []);

  const save = async (patch: Partial<ExecutionSettings>) => {
    if (!settings) return;
    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.executions.saveSettings(patch);
      if (!response.ok) {
        const err = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(err.error ?? '保存失败');
      }
      setSettings(await response.json() as ExecutionSettings);
      setNotice('已保存');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败');
    } finally {
      setIsSaving(false);
    }
  };

  if (!settings) {
    return <div className="p-4 text-xs text-muted-foreground">{notice ?? '加载编排设置中...'}</div>;
  }

  const toggleProject = (projectPath: string) => {
    const exists = settings.allowedProjectPaths.includes(projectPath);
    const next = exists
      ? settings.allowedProjectPaths.filter((item) => item !== projectPath)
      : [...settings.allowedProjectPaths, projectPath];
    void save({ allowedProjectPaths: next });
  };

  return (
    <div className="space-y-6 text-sm">
      <div>
        <h3 className="text-base font-semibold text-foreground">多代理编排与执行内核</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          控制聊天内总控会话跨引擎派发 Worker 的总开关、项目白名单、权限上限与并发槽位。
        </p>
      </div>

      <div className="space-y-4 rounded-xl border border-border bg-card p-4">
        <label className="flex items-start justify-between gap-3">
          <div>
            <div className="font-medium">启用聊天内多代理编排</div>
            <div className="text-xs text-muted-foreground">开启后，白名单项目中的总控会话将通过模型不可见的传输层获得 `/mcp/execution`</div>
          </div>
          <input
            type="checkbox"
            checked={settings.enabled}
            disabled={isSaving}
            onChange={(event) => void save({ enabled: event.target.checked })}
            className="mt-1 h-4 w-4"
          />
        </label>

        <label className="flex items-start justify-between gap-3 border-t border-border pt-4">
          <div>
            <div className="font-medium">允许执行仓库 worktree `postCreate` 命令</div>
            <div className="text-xs text-muted-foreground">仅对下方白名单内项目生效；取消任务时按进程组强制退出并确认</div>
          </div>
          <input
            type="checkbox"
            checked={settings.allowWorktreePostCreate}
            disabled={isSaving}
            onChange={(event) => void save({ allowWorktreePostCreate: event.target.checked })}
            className="mt-1 h-4 w-4"
          />
        </label>

        <div className="border-t border-border pt-4">
          <div className="mb-2 font-medium">Worker 默认权限模式</div>
          <select
            value={settings.defaultPermissionMode}
            disabled={isSaving}
            onChange={(event) => void save({ defaultPermissionMode: event.target.value as ExecutionSettings['defaultPermissionMode'] })}
            className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs"
          >
            <option value="bypassPermissions">bypassPermissions（默认无审批执行）</option>
            <option value="acceptEdits">acceptEdits（自动同意编辑）</option>
            <option value="default">default（标准审批）</option>
            <option value="plan">plan（只读调研）</option>
          </select>
        </div>

        <label className="flex items-start justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 p-3">
          <div>
            <div className="font-medium text-amber-900 dark:text-amber-200">
              允许无审批执行（bypassPermissions）并可高于总控当前审批模式
            </div>
            <div className="mt-0.5 text-xs text-amber-800/90 dark:text-amber-200/80">
              风险提示：无 OS 级沙箱隔离；未勾选时，Worker 权限严格不高于发起该任务的总控会话权限。
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.allowPermissionElevation}
            disabled={isSaving}
            onChange={(event) => void save({ allowPermissionElevation: event.target.checked })}
            className="mt-1 h-4 w-4"
          />
        </label>
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="font-medium">轻/重池并发上限</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="space-y-1 text-xs">
            <span className="text-muted-foreground">轻池单引擎上限（ZCode / OpenCode）</span>
            <input
              type="number"
              min={1}
              max={16}
              value={settings.lightPoolPerProviderLimit}
              onChange={(event) => void save({ lightPoolPerProviderLimit: Number(event.target.value) })}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-muted-foreground">重池单引擎上限（Claude / Codex / Agy）</span>
            <input
              type="number"
              min={1}
              max={8}
              value={settings.heavyPoolPerProviderLimit}
              onChange={(event) => void save({ heavyPoolPerProviderLimit: Number(event.target.value) })}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-muted-foreground">全局并发上限</span>
            <input
              type="number"
              min={1}
              max={32}
              value={settings.globalConcurrencyLimit}
              onChange={(event) => void save({ globalConcurrencyLimit: Number(event.target.value) })}
              className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5"
            />
          </label>
        </div>
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <div className="font-medium">允许编排的项目白名单</div>
        {projects.length === 0 ? (
          <p className="text-xs text-muted-foreground">当前没有可选项目</p>
        ) : (
          <div className="max-h-56 space-y-2 overflow-y-auto">
            {projects.map((project) => {
              const projectPath = project.fullPath || project.path || '';
              if (!projectPath) return null;
              const checked = settings.allowedProjectPaths.includes(projectPath);
              return (
                <label key={projectPath} className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-accent/50">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isSaving}
                    onChange={() => toggleProject(projectPath)}
                    className="h-4 w-4"
                  />
                  <span className="min-w-0 truncate font-mono text-xs">{projectPath}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>

      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
    </div>
  );
}
