import { createRef } from 'react';
import { act, render } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { VirtualizerHandle } from 'virtua';

// virtua 在模块加载时就把 setTimeout 存成了常量，假定时器必须先于它的导入生效。
vi.hoisted(() => { vi.useFakeTimers(); });

import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import type { ChatMessage, Project, ProjectSession } from '@/shared/types';

// 只替换行内容、工具组和导出菜单；virtua 保持真实，锁死出在它的滚动观察器里。
vi.mock('@/modules/chat/transcript/MessageComponent', () => ({
  default: ({ message }: { message: ChatMessage }) => <div>{message.content}</div>,
}));
vi.mock('@/modules/chat/transcript/ToolGroupContainer', () => ({ default: () => null }));
vi.mock('@/modules/chat/transcript/ChatExportMenu', () => ({ default: () => null }));

// 与真机报告一致：iPhone、iOS 18.7，面板视口 393×548。
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1';
const VIEWPORT_WIDTH = 393;
const VIEWPORT_HEIGHT = 548;
const ROW_COUNT = 80;
const ROW_PX = 100;
const GROW_PX = 20;
// virtua 判定「滚动结束」的静默时长；到点后滚动方向归零，行高变化才会立刻改写滚动偏移。
const SCROLL_END_QUIET_MS = 150;

const resizeCallbacks: ResizeObserverCallback[] = [];

type Entry = { target: Element; contentRect: { width: number; height: number } };

/** jsdom 不派发触摸，面板上的滚动筛查又要读 `touches`，所以手工带上。 */
function touchEvent(type: string, touches: unknown[]): Event {
  const event = new Event(type);
  Object.defineProperty(event, 'touches', { value: touches });
  return event;
}

const project: Project = { projectId: 'repro', displayName: 'repro', fullPath: '/tmp/repro' };
const session = { id: 's1' } as ProjectSession;
const items: ChatMessage[] = Array.from({ length: ROW_COUNT }, (_, i) => ({
  id: `m${i}`, type: 'assistant' as const, content: `row ${i}`, timestamp: '2026-12-14T00:00:00Z',
}));

const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
const originalScrollBy = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollBy');

beforeEach(() => {
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: IPHONE_UA });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) {
      resizeCallbacks.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // 真实浏览器里 scrollBy 立刻改写 scrollTop，滚动事件要到下一帧才派发；这里只还原前一半。
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value: function (this: Element, options: ScrollToOptions) {
      this.scrollTop = options.top ?? this.scrollTop;
    },
  });
  Object.defineProperty(Element.prototype, 'scrollBy', {
    configurable: true,
    writable: true,
    value: function (this: Element, options: ScrollToOptions) {
      this.scrollTop += options.top ?? 0;
    },
  });
});

afterAll(() => vi.useRealTimers());

afterEach(() => {
  resizeCallbacks.length = 0;
  vi.unstubAllGlobals();
  for (const [name, descriptor] of [['scrollTo', originalScrollTo], ['scrollBy', originalScrollBy]] as const) {
    if (descriptor) {
      Object.defineProperty(Element.prototype, name, descriptor);
    } else {
      delete (Element.prototype as { scrollTo?: unknown; scrollBy?: unknown })[name];
    }
  }
});

/**
 * 挂上真实的 ChatMessagesPane 和 virtua。jsdom 没有布局，行高全部由测试经
 * ResizeObserver 回调上报。
 */
async function setup() {
  const scrollRef = createRef<HTMLDivElement>();
  const virtualizerRef = createRef<VirtualizerHandle>();
  render(
    <ChatMessagesPane
      scrollRef={scrollRef}
      virtualizerRef={virtualizerRef}
      onScroll={() => {}}
      shiftOnPrepend={false}
      transcriptItems={items}
      chatMessages={items}
      selectedSession={session}
      provider="codex"
      isLoadingMoreMessages={false}
      highlightedItemIndex={null}
      createDiff={() => []}
      onQuoteInReply={() => {}} onOpenQuoteSource={() => {}} selectedProject={project}
      bottomClearance={0}
    />,
  );
  const pane = scrollRef.current!;
  // virtua 在微任务里才挂上滚动与触摸监听。
  await act(async () => {});

  const heights = new WeakMap<Element, number>();
  const rowElements = () =>
    Array.from(pane.querySelectorAll<HTMLElement>('div[style*="position: absolute"]'));
  const deliver = (entries: Entry[]) =>
    act(() => { resizeCallbacks[0]!(entries as ResizeObserverEntry[], {} as ResizeObserver); });

  const measureNewRows = () => {
    const fresh = rowElements().filter((element) => !heights.has(element));
    if (!fresh.length) return false;
    for (const element of fresh) {
      // jsdom 的 offsetParent 恒为 null，virtua 会因此跳过这些行。
      Object.defineProperty(element, 'offsetParent', { configurable: true, get: () => document.body });
      heights.set(element, ROW_PX);
    }
    deliver(fresh.map((target) => ({ target, contentRect: { width: VIEWPORT_WIDTH, height: ROW_PX } })));
    return true;
  };

  deliver([{ target: pane, contentRect: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT } }]);
  while (measureNewRows()) { /* 测量会改变范围，新挂载的行要接着测 */ }

  return {
    pane,
    deliver,
    heights,
    rowElements,
    measureNewRows,
    /** 让视口上方的第一行长高：它会把锚点行整体下推，virtua 于是改写滚动偏移。 */
    growFirstRow: () => {
      const [first] = rowElements().sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
      const height = (heights.get(first!) ?? ROW_PX) + GROW_PX;
      heights.set(first!, height);
      deliver([{ target: first!, contentRect: { width: VIEWPORT_WIDTH, height } }]);
    },
    /** 一次没有位移的触摸：手指按下再抬起。 */
    tap: () => act(() => {
      pane.dispatchEvent(touchEvent('touchstart', [{ identifier: 1, clientY: 300 }]));
      pane.dispatchEvent(touchEvent('touchend', []));
    }),
    /** 浏览器为上一次 scrollBy 派发的滚动事件。 */
    flushScrollEvent: () => act(() => { pane.dispatchEvent(new Event('scroll')); }),
  };
}

/** 走到「手指已离开、滚动已停、视口停在中段」的稳定态。 */
async function settledAtMiddle() {
  const world = await setup();
  await act(async () => { world.pane.scrollTop = 3000; });
  world.flushScrollEvent();
  while (world.measureNewRows()) { /* 同上 */ }
  vi.advanceTimersByTime(SCROLL_END_QUIET_MS);
  return world;
}

/**
 * 把挂起的定时器全部跑完。真实浏览器里每个定时器回调之后都会清一次微任务，
 * `runAllTimers` 却是同步跑完的，所以要和微任务交替着来。
 */
async function drainTimers() {
  for (let round = 0; round < 3; round++) {
    vi.runAllTimers();
    await act(async () => {});
  }
}

it('the iOS momentum workaround hides overflow only until its restore timer runs', async () => {
  const world = await settledAtMiddle();

  world.tap();
  world.growFirstRow();
  // 抬手后的第一次修正先武装 virtua 的惯性标记，自身不触发 hack。
  expect(world.pane.style.overflowY).toBe('');
  world.flushScrollEvent();

  world.growFirstRow();
  expect(world.pane.style.overflowY).toBe('hidden');

  await drainTimers();
  expect(world.pane.style.overflowY).toBe('');
});

it('the transcript scroll container does not stay overflow-hidden when the workaround fires twice', async () => {
  const world = await settledAtMiddle();

  world.tap();
  world.growFirstRow();
  world.flushScrollEvent();

  world.growFirstRow();
  // 瞬时的 hidden 是 hack 的正常形态，必须原样保留。
  expect(world.pane.style.overflowY).toBe('hidden');

  // 还原定时器还没轮到执行，帧又推进了一步：上一次修正的滚动事件到达，流式行再次长高。
  world.flushScrollEvent();
  world.growFirstRow();

  await drainTimers();
  // 内联 overflow-y 一旦残留 hidden，浏览器就不再响应触摸滚动，直到刷新页面。
  expect(world.pane.style.overflowY).toBe('');
});
