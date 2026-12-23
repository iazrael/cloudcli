import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BotMemorySettingsTab } from '@/modules/settings/tabs/BotMemorySettingsTab';
import { api } from '@/shared/api';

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
    const ollamaBtn = await screen.findByRole('button', { name: /botMemory\.presetOllama/i });
    fireEvent.click(ollamaBtn);

    const modelInput = screen.getByLabelText(/botMemory\.modelLabel/i) as HTMLInputElement;
    expect(modelInput.value).toBe('bge-m3');

    fireEvent.click(screen.getByRole('button', { name: /botMemory\.testConnection/i }));
    const statusBanner = await screen.findByRole('status');
    expect(statusBanner.textContent).toContain('botMemory.testErrorDetail');
  });
});
