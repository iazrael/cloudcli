// Executions module barrel: exposes coordinator strip, workspace panel, cross-project task panel, and orchestration hooks.
export { ExecutionTaskStrip } from '@/modules/executions/ExecutionTaskStrip';
export { ExecutionsPanel, ExecutionTaskPanel } from '@/modules/executions/ExecutionsPanel';
export { useExecutionEnabled } from '@/modules/executions/hooks/useExecutionEnabled';
export { useExecutionTasks } from '@/modules/executions/hooks/useExecutionTasks';
