import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { requestPathsExist } from '@/shared/api';
import { createBatchedAccountRequester } from '@/shared/batchedRequester';
import type { PathExistenceKind, PathExistenceRequest, PathExistenceResult } from '@/shared/types';

/** 探测结论：pending 表示还没有可用结论；missing 表示明确不存在、无权限或不可在当前上下文打开。 */
type PathExistenceVerdict = 'pending' | 'exists' | 'missing' | 'unknown';
type PathExistenceProbe = { verdict: PathExistenceVerdict; kind?: PathExistenceKind };
type PathExistenceSource = Omit<PathExistenceRequest, 'id'>;

const PENDING_PROBE: PathExistenceProbe = { verdict: 'pending' };
const UNKNOWN_PROBE: PathExistenceProbe = { verdict: 'unknown' };
const MISSING_PROBE: PathExistenceProbe = { verdict: 'missing' };

const pathProbes = createBatchedAccountRequester<PathExistenceSource, PathExistenceProbe, void>({
  cacheKey: (source) => JSON.stringify(source),
  send: requestPathsExist,
  settle: (batch, payload) => {
    const { results } = payload as { results: PathExistenceResult[] };
    for (const item of batch) {
      const match = results.find((result) => result.id === item.id);
      if (match?.status === 200) {
        const hit: PathExistenceProbe = { verdict: 'exists', kind: match.kind };
        item.entry.value = hit;
        item.resolve(hit);
        continue;
      }
      // 失败结论不进缓存：文件稍后被创建时，下一次挂载会重新探测并恢复可点。
      item.drop();
      item.resolve(match?.status === 404 || match?.status === 403 ? MISSING_PROBE : UNKNOWN_PROBE);
    }
  },
  // 网络或接口失败按未知处理，调用方保持引用可点。
  fail: (batch) => { for (const item of batch) { item.drop(); item.resolve(UNKNOWN_PROBE); } },
});

/** 聊天 Markdown 专用：挂载时探测本地文件、目录引用的可读性与类型，明确不可读或不可打开的引用由调用方退回普通文字。 */
export function usePathExists(source: PathExistenceSource | null): PathExistenceProbe {
  // 订阅账号事件：缓存失效后通过重渲染重新探测。
  useSyncExternalStore(pathProbes.subscribe, pathProbes.snapshot, () => '');
  const sourceKey = source ? JSON.stringify(source) : '';
  // 只展示当前引用的结论与路径类型，忽略换引用或卸载后的旧异步结果。
  const [probeState, setProbeState] = useState<{ key: string; probe: PathExistenceProbe } | null>(null);
  // 请求代次只供异步流程比较，不参与渲染。
  const active = useRef({ key: sourceKey, serial: 0 });
  useEffect(() => {
    if (active.current.key !== sourceKey) active.current = { key: sourceKey, serial: active.current.serial + 1 };
  }, [sourceKey]);
  useEffect(() => {
    if (!sourceKey) return;
    let disposed = false;
    const serial = ++active.current.serial;
    queueMicrotask(() => {
      if (disposed) return;
      pathProbes.request(JSON.parse(sourceKey) as PathExistenceRequest).then((probe) => {
        if (!disposed && active.current.key === sourceKey && active.current.serial === serial) setProbeState({ key: sourceKey, probe });
      }).catch(() => {
        // 账号切换会拒绝在途请求；按未知处理，调用方保持引用可点。
        if (!disposed && active.current.key === sourceKey && active.current.serial === serial) setProbeState({ key: sourceKey, probe: UNKNOWN_PROBE });
      });
    });
    return () => { disposed = true; };
  }, [sourceKey]);
  if (!sourceKey) return UNKNOWN_PROBE;
  return probeState?.key === sourceKey ? probeState.probe : PENDING_PROBE;
}

/**
 * 双候选探测（会话工作树优先、项目根兜底）：任一候选存在即算存在并给出
 * 该候选路径及条目类型；全部非空候选都明确缺失才算缺失；有待定结论保持
 * pending，有未知结论保持 unknown，调用方据此维持可点。
 */
export function usePathExistsCandidates(
  primary: PathExistenceSource | null,
  fallback: PathExistenceSource | null,
): { verdict: PathExistenceVerdict; existsPath: string | null; kind?: PathExistenceKind } {
  const primaryProbe = usePathExists(primary);
  const fallbackProbe = usePathExists(fallback);
  if (primary && primaryProbe.verdict === 'exists') {
    return { verdict: 'exists', existsPath: primary.path, kind: primaryProbe.kind };
  }
  if (fallback && fallbackProbe.verdict === 'exists') {
    return { verdict: 'exists', existsPath: fallback.path, kind: fallbackProbe.kind };
  }
  const verdicts = [primary ? primaryProbe.verdict : null, fallback ? fallbackProbe.verdict : null].filter(
    (v): v is PathExistenceVerdict => v !== null,
  );
  if (verdicts.length === 0) return { verdict: 'unknown', existsPath: null };
  if (verdicts.every((verdict) => verdict === 'missing')) return { verdict: 'missing', existsPath: null };
  if (verdicts.some((verdict) => verdict === 'unknown')) return { verdict: 'unknown', existsPath: null };
  return { verdict: 'pending', existsPath: null };
}
