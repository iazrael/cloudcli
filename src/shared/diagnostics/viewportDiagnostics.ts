/**
 * Live viewport, virtual-keyboard and composer geometry trace for mobile debugging.
 *
 * Mobile Safari's relationship between `window.innerHeight`, `visualViewport`,
 * `position: fixed`, and dynamic/liquid-glass toolbars varies across iOS versions
 * and cannot be reproduced reliably in desktop simulators. This recorder captures
 * pure numeric geometry snapshots whenever keyboard/viewport/fullscreen events
 * fire, and folds them into the single diagnostics report exported from the chat
 * menu or Settings → Diagnostics.
 *
 * Privacy: records only pixel numbers, CSS property values, and element role tags
 * (e.g. `TEXTAREA[prompt-input-textarea]`). Never reads input values or chat text.
 *
 * Consumers: `useVisualViewportKeyboardOffset`, `ChatComposer`, `diagnosticsReport`,
 * and `DiagnosticsSettingsTab`.
 */

const STORAGE_KEY = 'cloudcli-viewport-diagnostics-v1';

/** Ring buffer cap; enough to capture several focus / fullscreen / blur cycles. */
const MAX_SAMPLES = 120;

/** Drop duplicate high-frequency scroll/resize frames with identical geometry within this window. */
const DEDUPE_WINDOW_MS = 50;

export type ViewportRectSummary = {
  top: number;
  bottom: number;
  height: number;
  width: number;
};

export type ComputedLayoutSummary = {
  position: string;
  top: string;
  bottom: string;
  height: string;
};

export type ViewportDiagnosticSample = {
  /** Milliseconds since page load (`performance.now()`). */
  at: number;
  takenAt: string;
  trigger: string;
  env: {
    isPwaMode: boolean;
    displayModeStandalone: boolean;
    isFullscreenComposer: boolean;
    keyboardOpenAttr: boolean;
    activeElement: string | null;
  };
  viewport: {
    innerWidth: number;
    innerHeight: number;
    docClientWidth: number;
    docClientHeight: number;
    docScrollHeight: number;
    scrollX: number;
    scrollY: number;
    screenHeight: number;
    screenAvailHeight: number;
    visualViewport: {
      width: number;
      height: number;
      offsetTop: number;
      offsetLeft: number;
      pageTop: number;
      pageLeft: number;
      scale: number;
    } | null;
    /** Raw browser coordinate probes, unaffected by app keyboard CSS rules. */
    probes: {
      fixedInset0: ViewportRectSummary | null;
      fixedBottom0: { top: number; bottom: number } | null;
      svh100Height: number | null;
      dvh100Height: number | null;
      lvh100Height: number | null;
    };
  };
  cssVars: {
    keyboardHeight: string;
    visualViewportTop: string;
    visualViewportHeight: string;
    safeAreaTop: string;
    safeAreaBottom: string;
    headerTotalPadding: string;
  };
  elements: {
    shell: { rect: ViewportRectSummary; computed: ComputedLayoutSummary } | null;
    header: { rect: ViewportRectSummary } | null;
    composer: { rect: ViewportRectSummary; computed: ComputedLayoutSummary } | null;
    promptForm: { rect: ViewportRectSummary } | null;
    textarea: {
      rect: ViewportRectSummary;
      scrollHeight: number;
      clientHeight: number;
      scrollTop: number;
      styleHeight: string;
      computedMaxHeight: string;
      fullscreenEditor: boolean;
    } | null;
    footer: { rect: ViewportRectSummary } | null;
  };
};

type ProbeSet = {
  fixedInset0: HTMLDivElement;
  fixedBottom0: HTMLDivElement;
  svh100: HTMLDivElement;
  dvh100: HTMLDivElement;
  lvh100: HTMLDivElement;
};

let probeSet: ProbeSet | null = null;
let samples: ViewportDiagnosticSample[] = loadPersistedSamples();

function round1(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function summarizeRect(el: Element | null): ViewportRectSummary | null {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return {
    top: round1(rect.top),
    bottom: round1(rect.bottom),
    height: round1(rect.height),
    width: round1(rect.width),
  };
}

function summarizeComputedLayout(el: Element | null): ComputedLayoutSummary | null {
  if (!el) return null;
  const computed = window.getComputedStyle(el);
  return {
    position: computed.position,
    top: computed.top,
    bottom: computed.bottom,
    height: computed.height,
  };
}

function describeActiveElement(): string | null {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (!active) return null;
  const slot = active.getAttribute('data-slot');
  if (slot) {
    return `${active.tagName}[${slot}]`;
  }
  if (active.id) {
    return `${active.tagName}#${active.id}`;
  }
  return active.tagName;
}

function createProbeElement(cssText: string): HTMLDivElement {
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.dataset.viewportDiagProbe = 'true';
  el.style.cssText = `position:fixed;pointer-events:none;visibility:hidden;z-index:-1;${cssText}`;
  return el;
}

function ensureProbes(): ProbeSet | null {
  if (typeof document === 'undefined' || !document.body) {
    return null;
  }
  if (probeSet && probeSet.fixedInset0.isConnected) {
    return probeSet;
  }

  // Inline styles avoid `.fixed.inset-0` class selectors (such as PWA mode overrides),
  // so these probes reflect raw browser layout/visual viewport coordinates.
  const next: ProbeSet = {
    fixedInset0: createProbeElement('top:0;right:0;bottom:0;left:0;'),
    fixedBottom0: createProbeElement('left:0;right:0;bottom:0;height:1px;'),
    svh100: createProbeElement('top:0;left:0;width:1px;height:100svh;'),
    dvh100: createProbeElement('top:0;left:0;width:1px;height:100dvh;'),
    lvh100: createProbeElement('top:0;left:0;width:1px;height:100lvh;'),
  };

  document.body.append(
    next.fixedInset0,
    next.fixedBottom0,
    next.svh100,
    next.dvh100,
    next.lvh100,
  );
  probeSet = next;
  return next;
}

function measureUnitHeight(el: HTMLDivElement): number | null {
  const h = el.getBoundingClientRect().height;
  return Number.isFinite(h) && h > 0 ? round1(h) : null;
}

function loadPersistedSamples(): ViewportDiagnosticSample[] {
  if (typeof window === 'undefined') {
    return [];
  }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-MAX_SAMPLES) : [];
  } catch {
    return [];
  }
}

function persistSamples(): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(samples));
  } catch {
    // Private browsing or quota errors must never disrupt the UI.
  }
}

function isDuplicateHighFreqFrame(
  prev: ViewportDiagnosticSample | undefined,
  next: ViewportDiagnosticSample,
): boolean {
  if (!prev) return false;
  if (prev.trigger !== next.trigger) return false;
  if (next.at - prev.at > DEDUPE_WINDOW_MS) return false;
  return (
    prev.env.activeElement === next.env.activeElement
    && prev.env.isFullscreenComposer === next.env.isFullscreenComposer
    && prev.env.keyboardOpenAttr === next.env.keyboardOpenAttr
    && prev.viewport.innerHeight === next.viewport.innerHeight
    && prev.viewport.scrollY === next.viewport.scrollY
    && prev.viewport.visualViewport?.height === next.viewport.visualViewport?.height
    && prev.viewport.visualViewport?.offsetTop === next.viewport.visualViewport?.offsetTop
    && prev.elements.shell?.rect.top === next.elements.shell?.rect.top
    && prev.elements.shell?.rect.bottom === next.elements.shell?.rect.bottom
    && prev.elements.composer?.rect.top === next.elements.composer?.rect.top
    && prev.elements.composer?.rect.bottom === next.elements.composer?.rect.bottom
  );
}

/**
 * Captures one viewport/composer geometry sample and appends it to the ring buffer.
 *
 * Consumers: `useVisualViewportKeyboardOffset`, `ChatComposer`, and `diagnosticsReport`.
 */
export function recordViewportSample(trigger: string): ViewportDiagnosticSample | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  const root = document.documentElement;
  const rootComputed = window.getComputedStyle(root);
  const vv = window.visualViewport;
  const probes = ensureProbes();

  const shellEl = document.querySelector('[data-workspace-shell="true"]');
  const headerEl = document.querySelector('header');
  const composerEl = document.querySelector('[data-composer-fullscreen="true"], .chat-composer-shell');
  const promptFormEl = document.querySelector('form[data-slot="prompt-input"]');
  const textareaEl = document.querySelector<HTMLTextAreaElement>('textarea[data-slot="prompt-input-textarea"]');
  const footerEl = document.querySelector('[data-slot="prompt-input-footer"]');

  const shellRect = summarizeRect(shellEl);
  const shellComputed = summarizeComputedLayout(shellEl);
  const headerRect = summarizeRect(headerEl);
  const composerRect = summarizeRect(composerEl);
  const composerComputed = summarizeComputedLayout(composerEl);
  const promptFormRect = summarizeRect(promptFormEl);
  const textareaRect = summarizeRect(textareaEl);
  const footerRect = summarizeRect(footerEl);

  const fixedBottomRect = probes ? probes.fixedBottom0.getBoundingClientRect() : null;

  const sample: ViewportDiagnosticSample = {
    at: Math.round(typeof performance !== 'undefined' ? performance.now() : Date.now()),
    takenAt: new Date().toISOString(),
    trigger,
    env: {
      isPwaMode: document.body?.classList.contains('pwa-mode') ?? false,
      displayModeStandalone: typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)').matches
        : false,
      isFullscreenComposer: document.querySelector('[data-composer-fullscreen="true"]') !== null,
      keyboardOpenAttr: root.dataset.keyboardOpen === 'true',
      activeElement: describeActiveElement(),
    },
    viewport: {
      innerWidth: round1(window.innerWidth),
      innerHeight: round1(window.innerHeight),
      docClientWidth: round1(root.clientWidth),
      docClientHeight: round1(root.clientHeight),
      docScrollHeight: round1(root.scrollHeight),
      scrollX: round1(window.scrollX),
      scrollY: round1(window.scrollY),
      screenHeight: round1(window.screen?.height ?? 0),
      screenAvailHeight: round1(window.screen?.availHeight ?? 0),
      visualViewport: vv
        ? {
          width: round1(vv.width),
          height: round1(vv.height),
          offsetTop: round1(vv.offsetTop),
          offsetLeft: round1(vv.offsetLeft),
          pageTop: round1(vv.pageTop),
          pageLeft: round1(vv.pageLeft),
          scale: round1(vv.scale),
        }
        : null,
      probes: {
        fixedInset0: probes ? summarizeRect(probes.fixedInset0) : null,
        fixedBottom0: fixedBottomRect
          ? { top: round1(fixedBottomRect.top), bottom: round1(fixedBottomRect.bottom) }
          : null,
        svh100Height: probes ? measureUnitHeight(probes.svh100) : null,
        dvh100Height: probes ? measureUnitHeight(probes.dvh100) : null,
        lvh100Height: probes ? measureUnitHeight(probes.lvh100) : null,
      },
    },
    cssVars: {
      keyboardHeight: root.style.getPropertyValue('--keyboard-height').trim(),
      visualViewportTop: root.style.getPropertyValue('--visual-viewport-top').trim(),
      visualViewportHeight: root.style.getPropertyValue('--visual-viewport-height').trim(),
      safeAreaTop: rootComputed.getPropertyValue('--safe-area-inset-top').trim(),
      safeAreaBottom: rootComputed.getPropertyValue('--safe-area-inset-bottom').trim(),
      headerTotalPadding: rootComputed.getPropertyValue('--header-total-padding').trim(),
    },
    elements: {
      shell: shellRect && shellComputed ? { rect: shellRect, computed: shellComputed } : null,
      header: headerRect ? { rect: headerRect } : null,
      composer: composerRect && composerComputed ? { rect: composerRect, computed: composerComputed } : null,
      promptForm: promptFormRect ? { rect: promptFormRect } : null,
      textarea: textareaEl && textareaRect
        ? {
          rect: textareaRect,
          scrollHeight: round1(textareaEl.scrollHeight),
          clientHeight: round1(textareaEl.clientHeight),
          scrollTop: round1(textareaEl.scrollTop),
          styleHeight: textareaEl.style.height,
          computedMaxHeight: window.getComputedStyle(textareaEl).maxHeight,
          fullscreenEditor: textareaEl.dataset.fullscreenEditor === 'true',
        }
        : null,
      footer: footerRect ? { rect: footerRect } : null,
    },
  };

  if (isDuplicateHighFreqFrame(samples[samples.length - 1], sample)) {
    return sample;
  }

  samples.push(sample);
  if (samples.length > MAX_SAMPLES) {
    samples = samples.slice(-MAX_SAMPLES);
  }
  persistSamples();
  return sample;
}

/** Consumer: `diagnosticsReport`. */
export function readViewportDiagnostics(): readonly ViewportDiagnosticSample[] {
  return samples;
}

/** Consumer: `DiagnosticsSettingsTab` and unit tests. */
export function resetViewportDiagnostics(): void {
  samples = [];
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage access failures.
    }
  }
}
