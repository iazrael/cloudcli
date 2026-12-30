import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as providerAuthModule from '@/modules/provider-auth';
import { BotMemorySettingsTab } from '@/modules/settings/tabs/BotMemorySettingsTab';
import { api } from '@/shared/api';
import * as providerModelCatalogHook from '@/shared/hooks/useProviderModelCatalog';

const LOOPBACK = '127.0.0.1';
const OMLX_URL = `http://${LOOPBACK}:8000/v1/embeddings`;

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

describe('BotMemorySettingsTab', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => undefined;
    }
    vi.spyOn(api.bots, 'getConsolidationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            mode: 'bot_default',
            provider: null,
            model: null,
            effort: null,
          },
        },
      }),
    );
    vi.spyOn(api.bots, 'getExternalMemoryStatus').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          status: {
            qmd: {
              configured: false,
              url: null,
              collections: [],
              searchMode: 'lex',
              timeoutMs: 8000,
              hasApiKey: false,
            },
          },
        },
      }),
    );
  });

  it('loads env-backed settings, supports oMLX preset, tests connectivity, saves without overwriting apiKey, and resets', async () => {
    vi.spyOn(api.bots, 'getEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: true,
            endpointUrl: OMLX_URL,
            model: 'bge-m3-mlx-8bit',
            timeoutMs: 8000,
            minVectorCosine: 0.42,
            hasApiKey: true,
            apiKeyPreview: 'sk-••••9876',
            source: 'env',
            envConfigured: true,
          },
        },
      }),
    );

    const testSpy = vi.spyOn(api.bots, 'testEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          result: {
            ok: true,
            latencyMs: 36,
            model: 'bge-m3-mlx-8bit',
            dimensions: 1024,
          },
        },
      }),
    );

    const updateSpy = vi.spyOn(api.bots, 'updateEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: true,
            endpointUrl: OMLX_URL,
            model: 'Qwen3-Embedding-0.6B-8bit',
            timeoutMs: 8000,
            minVectorCosine: 0.42,
            hasApiKey: true,
            apiKeyPreview: 'sk-••••9876',
            source: 'ui',
            envConfigured: true,
          },
        },
      }),
    );

    const resetSpy = vi.spyOn(api.bots, 'resetEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: true,
            endpointUrl: OMLX_URL,
            model: 'bge-m3-mlx-8bit',
            timeoutMs: 8000,
            minVectorCosine: 0.42,
            hasApiKey: true,
            apiKeyPreview: 'sk-••••9876',
            source: 'env',
            envConfigured: true,
          },
        },
      }),
    );

    render(<BotMemorySettingsTab />);
    const tablist = screen.getByRole('tablist');
    expect(tablist.getAttribute('aria-label')).toBe('mainTabs.bots');
    expect(tablist.getAttribute('aria-label')).not.toBe('tabs.bots');
    fireEvent.click(screen.getByRole('tab', { name: /botsSubTabs\.retrieval/i }));

    const modelInput = (await screen.findByLabelText(/botMemory\.modelLabel/i)) as HTMLInputElement;
    expect(modelInput.value).toBe('bge-m3-mlx-8bit');

    // Run connectivity probe.
    fireEvent.click(screen.getByRole('button', { name: /botMemory\.testConnection/i }));
    await waitFor(() => {
      expect(testSpy).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByRole('status')).toBeTruthy();

    // Edit model and save without touching apiKey -> payload omits apiKey.
    fireEvent.change(modelInput, { target: { value: 'Qwen3-Embedding-0.6B-8bit' } });
    fireEvent.click(screen.getByRole('button', { name: /botMemory\.saveButton/i }));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        enabled: true,
        endpointUrl: OMLX_URL,
        model: 'Qwen3-Embedding-0.6B-8bit',
        minVectorCosine: 0.42,
        timeoutMs: 8000,
      });
    });

    // After switching to UI source, reset button appears and restores env defaults.
    const resetBtn = await screen.findByRole('button', { name: /botMemory\.resetToEnv/i });
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(((screen.getByLabelText(/botMemory\.modelLabel/i)) as HTMLInputElement).value).toBe('bge-m3-mlx-8bit');
    });
  });

  it('applies Ollama preset and displays connectivity failure banner', async () => {
    vi.spyOn(api.bots, 'getEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: false,
            endpointUrl: '',
            model: '',
            timeoutMs: 8000,
            minVectorCosine: 0.3,
            hasApiKey: false,
            apiKeyPreview: '',
            source: 'none',
            envConfigured: false,
          },
        },
      }),
    );
    vi.spyOn(api.bots, 'testEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          result: {
            ok: false,
            latencyMs: 12,
            model: 'bge-m3',
            error: 'Embedding HTTP 404',
          },
        },
      }),
    );

    render(<BotMemorySettingsTab />);
    const tablist = screen.getByRole('tablist');
    expect(tablist.getAttribute('aria-label')).toBe('mainTabs.bots');
    expect(tablist.getAttribute('aria-label')).not.toBe('tabs.bots');
    fireEvent.click(screen.getByRole('tab', { name: /botsSubTabs\.retrieval/i }));
    const ollamaBtn = await screen.findByRole('button', { name: /botMemory\.presetOllama/i });
    fireEvent.click(ollamaBtn);

    const modelInput = screen.getByLabelText(/botMemory\.modelLabel/i) as HTMLInputElement;
    expect(modelInput.value).toBe('bge-m3');

    fireEvent.click(screen.getByRole('button', { name: /botMemory\.testConnection/i }));
    const statusBanner = await screen.findByRole('status');
    expect(statusBanner.textContent).toContain('botMemory.testErrorDetail');
  });

  it('configures fixed consolidation engine via UnifiedModelPicker with model-dependent effort pills', async () => {
    vi.spyOn(api.bots, 'getEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: false,
            endpointUrl: '',
            model: '',
            timeoutMs: 8000,
            minVectorCosine: 0.3,
            hasApiKey: false,
            apiKeyPreview: '',
            source: 'none',
            envConfigured: false,
          },
        },
      }),
    );

    const installedAuth = {
      authenticated: true,
      email: null,
      loading: false,
      error: null,
      installed: true,
      method: null,
      loginCommand: null,
    };
    const uninstalledAuth = {
      authenticated: false,
      email: null,
      loading: false,
      error: null,
      installed: false,
      method: null,
      loginCommand: null,
    };
    vi.spyOn(providerAuthModule, 'useProviderAuthStatus').mockReturnValue({
      providerAuthStatus: {
        claude: installedAuth,
        codex: installedAuth,
        zcode: installedAuth,
        antigravity: installedAuth,
        opencode: uninstalledAuth,
      },
      refreshProviderAuthStatuses: async () => undefined,
      checkProviderAuthStatus: async () => installedAuth,
    });

    vi.spyOn(providerModelCatalogHook, 'useProviderModelCatalog').mockReturnValue({
      loading: false,
      reload: async () => undefined,
      catalog: {
        codex: {
          DEFAULT: 'gpt-5.4-mini',
          OPTIONS: [
            {
              value: 'gpt-5.4-mini',
              label: 'GPT-5.4 Mini',
              effort: {
                values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
                default: 'medium',
              },
            },
          ],
        },
        claude: {
          DEFAULT: 'claude-sonnet-4-6',
          OPTIONS: [
            {
              value: 'claude-sonnet-4-6',
              label: 'Claude Sonnet 4.6',
              effort: {
                values: [{ value: 'low' }, { value: 'max' }],
                default: 'low',
              },
            },
          ],
        },
      },
    });

    const updateSpy = vi.spyOn(api.bots, 'updateConsolidationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            mode: 'custom',
            provider: 'claude',
            model: 'claude-sonnet-4-6',
            effort: 'max',
          },
        },
      }),
    );

    const resetSpy = vi.spyOn(api.bots, 'resetConsolidationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            mode: 'bot_default',
            provider: null,
            model: null,
            effort: null,
          },
        },
      }),
    );

    render(<BotMemorySettingsTab />);

    // Enable fixed consolidation engine mode.
    const customToggle = await screen.findByRole('switch', { name: /botConsolidation\.customModeLabel/i });
    fireEvent.click(customToggle);

    // Open shared UnifiedModelPicker and switch to Codex GPT-5.4 Mini first.
    const pickerTrigger = await screen.findByRole('button', { name: /botConsolidation\.modelLabel/i });
    fireEvent.click(pickerTrigger);

    const codexOption = await screen.findByText('GPT-5.4 Mini');
    // A portal below Settings (z-9999) still accepts synthetic clicks in jsdom.
    expect(screen.getByRole('dialog').parentElement?.classList.contains('z-[10000]')).toBe(true);
    fireEvent.click(codexOption);

    // Effort slider dynamically reflects Codex GPT-5.4 Mini (`low`, `medium`, `high`).
    expect(pickerTrigger.textContent).toContain('GPT-5.4 Mini');
    expect(pickerTrigger.textContent).not.toContain('Codex');
    expect(pickerTrigger.querySelector('[title="Codex"]')).toBeTruthy();
    const medPill = await screen.findByRole('radio', { name: /effortTier\.medium|Med/i });
    expect(screen.queryByRole('radio', { name: /effortTier\.max|Max/i })).toBeNull();
    fireEvent.click(medPill);

    // Re-open picker and switch to Claude Sonnet 4.6 -> incompatible `medium` clears, `max` appears.
    fireEvent.click(screen.getByRole('button', { name: /botConsolidation\.modelLabel/i }));
    const claudeOption = await screen.findByText('Claude Sonnet 4.6');
    fireEvent.click(claudeOption);

    const maxPill = await screen.findByRole('radio', { name: /effortTier\.max|Max/i });
    expect(screen.queryByRole('radio', { name: /effortTier\.medium|Med/i })).toBeNull();
    fireEvent.click(maxPill);

    fireEvent.click(screen.getByRole('button', { name: /botConsolidation\.saveButton/i }));
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({
        mode: 'custom',
        provider: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'max',
        overrides: {
          consolidation: { mode: 'follow_default', provider: null, model: null, effort: null },
          dream: { mode: 'follow_default', provider: null, model: null, effort: null },
          agenda_check: { mode: 'follow_default', provider: null, model: null, effort: null },
          title_generation: { mode: 'follow_default', provider: null, model: null, effort: null },
        },
      });
    });

    // Reset restores bot_default mode.
    const resetBtn = await screen.findByRole('button', { name: /botConsolidation\.resetButton/i });
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('renders consolidation save/error notice on its own non-truncated row below wrapping action buttons', async () => {
    vi.spyOn(api.bots, 'getEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: false,
            endpointUrl: '',
            model: '',
            timeoutMs: 8000,
            minVectorCosine: 0.3,
            hasApiKey: false,
            apiKeyPreview: null,
            source: 'none',
            envConfigured: false,
          },
        },
      }),
    );

    vi.spyOn(api.bots, 'getConsolidationSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            mode: 'custom',
            provider: 'zcode',
            model: 'glm-5.3-flash',
            effort: 'low',
          },
        },
      }),
    );

    vi.spyOn(api.bots, 'updateConsolidationSettings')
      .mockResolvedValueOnce(
        jsonResponse({
          success: true,
          data: {
            settings: {
              mode: 'custom',
              provider: 'zcode',
              model: 'glm-5.3-flash',
              effort: 'low',
            },
          },
        }),
      )
      .mockRejectedValueOnce(new Error('save boom'));

    render(<BotMemorySettingsTab />);

    const saveBtn = await screen.findByRole('button', { name: /botConsolidation\.saveButton/i });
    const resetBtn = await screen.findByRole('button', { name: /botConsolidation\.resetButton/i });
    const actionsRow = saveBtn.parentElement;
    expect(actionsRow?.contains(resetBtn)).toBe(true);
    expect(actionsRow?.className).toContain('flex-wrap');

    fireEvent.click(saveBtn);
    const saveNotice = await screen.findByRole('status');
    expect(saveNotice.textContent).toContain('botConsolidation.saveSuccess');
    expect(saveNotice.className).not.toContain('truncate');
    expect(actionsRow?.contains(saveNotice)).toBe(false);
    expect(saveNotice.parentElement?.contains(actionsRow ?? null)).toBe(true);

    fireEvent.click(saveBtn);
    const errorNotice = await screen.findByRole('alert');
    expect(errorNotice.textContent).toContain('save boom');
    expect(errorNotice.className).not.toContain('truncate');
  });

  it('displays external knowledge base status and runs live connectivity probe in Retrieval sub-tab', async () => {
    vi.spyOn(api.bots, 'getEmbeddingSettings').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          settings: {
            enabled: false,
            endpointUrl: '',
            model: '',
            timeoutMs: 8000,
            minVectorCosine: 0.3,
            hasApiKey: false,
            apiKeyPreview: null,
            source: 'none',
            envConfigured: false,
          },
        },
      }),
    );
    vi.spyOn(api.bots, 'getExternalMemoryStatus').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          status: {
            qmd: {
              configured: true,
              url: 'http://127.0.0.1:8181',
              collections: ['nexus-kb'],
              searchMode: 'hybrid',
              timeoutMs: 600,
              hasApiKey: true,
            },
          },
        },
      }),
    );
    const probeSpy = vi.spyOn(api.bots, 'testExternalMemory').mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          result: {
            ok: true,
            provider: 'qmd',
            latencyMs: 24,
            hitsCount: 3,
          },
        },
      }),
    );

    render(<BotMemorySettingsTab />);
    const tablist = screen.getByRole('tablist');
    expect(tablist.getAttribute('aria-label')).toBe('mainTabs.bots');
    expect(tablist.getAttribute('aria-label')).not.toBe('tabs.bots');
    fireEvent.click(screen.getByRole('tab', { name: /botsSubTabs\.retrieval/i }));

    expect(await screen.findByText('http://127.0.0.1:8181')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /botExternalMemory\.testButton/i }));
    await waitFor(() => {
      expect(probeSpy).toHaveBeenCalledTimes(1);
    });
    const statusBanner = await screen.findByRole('status');
    expect(statusBanner.textContent).toContain('botExternalMemory.testSuccess');
  });
});
