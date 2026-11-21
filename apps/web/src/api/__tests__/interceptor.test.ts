/**
 * Axios interceptor tests
 *
 * Verifies:
 * - Request interceptor injects Bearer token from localStorage
 * - Request interceptor skips auth paths
 * - Response interceptor: 401 → refresh → retry with new token
 * - Response interceptor: concurrent 401s queue and share one refresh
 * - Response interceptor: no refresh token → clear storage and reject
 * - Response interceptor: refresh failure → clear storage and reject
 * - Response interceptor: non-401 errors pass through
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import type { AxiosError, AxiosResponse, InternalAxiosRequestConfig } from 'axios';

// Mock localStorage
const store: Record<string, string> = {};
const localStorageMock = {
  getItem: vi.fn((key: string) => store[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { store[key] = value; }),
  removeItem: vi.fn((key: string) => { delete store[key]; }),
  clear: vi.fn(() => { for (const k of Object.keys(store)) delete store[k]; }),
};
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock });

// We'll use a fresh axios instance per test via dynamic import + module reset
// to avoid module-level state (isRefreshing, failedQueue) leaking between tests.

function setAuthStorage(token: string | null, refreshToken: string | null) {
  if (token || refreshToken) {
    store['auth-storage'] = JSON.stringify({ state: { token, refreshToken } });
  } else {
    delete store['auth-storage'];
  }
}

describe('api interceptor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.clear();
    vi.resetModules();
  });

  describe('request interceptor', () => {
    it('injects Bearer token for non-auth paths', async () => {
      setAuthStorage('my-token', 'my-refresh');
      const { api } = await import('../index.js');

      // Use adapter to capture the request config
      const captured: InternalAxiosRequestConfig[] = [];
      api.defaults.adapter = async (config) => {
        captured.push(config);
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      };

      await api.get('/tasks');

      expect(captured[0].headers.Authorization).toBe('Bearer my-token');
    });

    it('still injects Bearer token for auth paths (isAuthPath only affects refresh)', async () => {
      setAuthStorage('my-token', 'my-refresh');
      const { api } = await import('../index.js');

      const captured: InternalAxiosRequestConfig[] = [];
      api.defaults.adapter = async (config) => {
        captured.push(config);
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      };

      await api.get('/auth/me');

      // Request interceptor injects Bearer for ALL paths.
      // isAuthPath is only used by response interceptor (skip refresh on 401).
      expect(captured[0].headers.Authorization).toBe('Bearer my-token');
    });

    it('does not inject when no token stored', async () => {
      setAuthStorage(null, null);
      const { api } = await import('../index.js');

      const captured: InternalAxiosRequestConfig[] = [];
      api.defaults.adapter = async (config) => {
        captured.push(config);
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      };

      await api.get('/tasks');

      expect(captured[0].headers.Authorization).toBeUndefined();
    });

    it('parses full zustand persist format {state:{token,...},version:0}', async () => {
      store['auth-storage'] = JSON.stringify({
        state: { token: 'abc', refreshToken: 'def', user: { id: '1' }, session: null, guestId: null },
        version: 0,
      });
      const { api } = await import('../index.js');

      const captured: InternalAxiosRequestConfig[] = [];
      api.defaults.adapter = async (config) => {
        captured.push(config);
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      };

      await api.get('/tasks');

      expect(captured[0].headers.Authorization).toBe('Bearer abc');
    });
  });

  describe('response interceptor — 401 refresh flow', () => {
    it('refreshes token and retries original request on 401', async () => {
      setAuthStorage('old-token', 'valid-refresh');
      const { api } = await import('../index.js');

      let callCount = 0;
      api.defaults.adapter = async (config) => {
        callCount++;
        // First call: return 401. Second call (retry): succeed.
        if (callCount === 1) {
          const err = new Error('Unauthorized') as AxiosError;
          err.response = { status: 401, data: { error: 'Unauthorized' } };
          err.config = { ...config, _retry: false };
          throw err;
        }
        return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
      };

      // Mock the refresh endpoint (standalone axios call to /auth/refresh)
      // The refreshToken function uses axios.post directly, so we mock the global axios.post
      const originalPost = axios.post;
      vi.spyOn(axios, 'post').mockImplementation(async (url: string, data?: unknown) => {
        if (url.includes('/auth/refresh')) {
          // { data } 壳（契约驱动批次 6/7）
          return { data: { data: { accessToken: 'new-token', refreshToken: 'new-refresh' } } } as AxiosResponse;
        }
        return originalPost(url, data);
      });

      const response = await api.get('/tasks');

      expect(response.data).toEqual({ ok: true });
      // localStorage should be updated with new tokens
      expect(localStorageMock.setItem).toHaveBeenCalledWith(
        'auth-storage',
        expect.stringContaining('new-token')
      );
    });

    it('does not restore Operator credentials when logout wins during an in-flight refresh', async () => {
      setAuthStorage('operator-token', 'operator-refresh');
      const { api } = await import('../index.js');
      let callCount = 0;
      api.defaults.adapter = async (config) => {
        callCount += 1;
        if (callCount === 1) {
          const error = new Error('Unauthorized') as AxiosError;
          error.response = { status: 401, data: { error: 'Unauthorized' } };
          error.config = { ...config, _retry: false };
          throw error;
        }
        return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
      };
      let resolveRefresh!: (response: AxiosResponse) => void;
      const postSpy = vi.spyOn(axios, 'post').mockImplementation(() => new Promise<AxiosResponse>((resolve) => {
        resolveRefresh = resolve;
      }));

      const request = api.get('/tasks');
      await vi.waitFor(() => expect(postSpy).toHaveBeenCalledOnce());
      setAuthStorage('guest-token', null);
      resolveRefresh({
        data: { data: { accessToken: 'restored-operator-token', refreshToken: 'restored-operator-refresh' } },
      } as AxiosResponse);

      await expect(request).rejects.toThrow();
      expect(callCount).toBe(1);
      expect(JSON.parse(store['auth-storage']).state).toMatchObject({ token: 'guest-token', refreshToken: null });
    });

    it('rejects when no refresh token is stored', async () => {
      setAuthStorage('old-token', null);
      const { api } = await import('../index.js');

      api.defaults.adapter = async (config) => {
        const err = new Error('Unauthorized') as AxiosError;
        err.response = { status: 401, data: { error: 'Unauthorized' } };
        err.config = { ...config, _retry: false };
        throw err;
      };

      await expect(api.get('/tasks')).rejects.toThrow();
      // Should clear auth storage
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('auth-storage');
    });

    it('rejects and clears storage when refresh fails', async () => {
      setAuthStorage('old-token', 'bad-refresh');
      const { api } = await import('../index.js');

      api.defaults.adapter = async (config) => {
        const err = new Error('Unauthorized') as AxiosError;
        err.response = { status: 401, data: { error: 'Unauthorized' } };
        err.config = { ...config, _retry: false };
        throw err;
      };

      vi.spyOn(axios, 'post').mockRejectedValue(new Error('Refresh failed'));

      await expect(api.get('/tasks')).rejects.toThrow('Refresh failed');
      expect(localStorageMock.removeItem).toHaveBeenCalledWith('auth-storage');
    });

    it('keeps stored credentials when a rotation conflict is still retryable', async () => {
      setAuthStorage('old-token', 'old-refresh');
      const { api } = await import('../index.js');

      api.defaults.adapter = async (config) => {
        const err = new Error('Unauthorized') as AxiosError;
        err.response = { status: 401, data: { error: 'Unauthorized' } };
        err.config = { ...config, _retry: false };
        throw err;
      };
      const conflict = new Error('Already rotated') as AxiosError;
      conflict.response = { status: 409, data: { error: { code: 'CONFLICT' } } };
      vi.spyOn(axios, 'post').mockRejectedValue(conflict);

      await expect(api.get('/tasks')).rejects.toThrow('Already rotated');
      expect(localStorageMock.removeItem).not.toHaveBeenCalledWith('auth-storage');
      expect(JSON.parse(store['auth-storage']).state).toMatchObject({ token: 'old-token', refreshToken: 'old-refresh' });
    });

    it('passes through non-401 errors', async () => {
      setAuthStorage('token', 'refresh');
      const { api } = await import('../index.js');

      api.defaults.adapter = async () => {
        const err = new Error('Server Error') as AxiosError;
        err.response = { status: 500, data: { error: 'Internal' } };
        err.config = { url: '/tasks', _retry: false };
        throw err;
      };

      await expect(api.get('/tasks')).rejects.toThrow('Server Error');
    });

    it('skips refresh for auth paths (login, register, etc.)', async () => {
      setAuthStorage('token', 'refresh');
      const { api } = await import('../index.js');

      api.defaults.adapter = async () => {
        const err = new Error('Bad credentials') as AxiosError;
        err.response = { status: 401, data: { error: 'Bad credentials' } };
        err.config = { url: '/auth/login', _retry: false };
        throw err;
      };

      const postSpy = vi.spyOn(axios, 'post');

      await expect(api.post('/auth/login', { email: 'a', password: 'b' })).rejects.toThrow();
      // Should NOT call refresh
      expect(postSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('/auth/refresh'),
        expect.anything()
      );
    });

    it('does not refresh again when the retried request also 401s (_retry dedup)', async () => {
      setAuthStorage('old-token', 'valid-refresh');
      const { api } = await import('../index.js');

      // Every call (original + retry) fails with 401
      api.defaults.adapter = async (config) => {
        const err = new Error('Unauthorized') as AxiosError;
        err.response = { status: 401, data: { error: 'Unauthorized' } };
        err.config = config;
        throw err;
      };

      let refreshCount = 0;
      vi.spyOn(axios, 'post').mockImplementation(async (url: string) => {
        if (url.includes('/auth/refresh')) {
          refreshCount++;
          // { data } 壳（契约驱动批次 6/7）
          return { data: { data: { accessToken: 'new-token', refreshToken: 'new-refresh' } } } as AxiosResponse;
        }
        throw new Error('unexpected post');
      });

      await expect(api.get('/tasks')).rejects.toThrow();
      // Original 401 triggers exactly one refresh; the retried request carries
      // _retry=true so its 401 must NOT trigger a second refresh.
      expect(refreshCount).toBe(1);
    });
  });

  describe('response interceptor — concurrent 401 queuing', () => {
    it('queues concurrent 401s and retries all after single refresh', async () => {
      setAuthStorage('old-token', 'valid-refresh');
      const { api } = await import('../index.js');

      let callCount = 0;
      api.defaults.adapter = async (config) => {
        callCount++;
        if (callCount <= 2) {
          // First two requests get 401
          const err = new Error('Unauthorized') as AxiosError;
          err.response = { status: 401, data: { error: 'Unauthorized' } };
          err.config = { ...config, _retry: false };
          throw err;
        }
        // Retries succeed
        return { data: { ok: callCount }, status: 200, statusText: 'OK', headers: {}, config };
      };

      let refreshCount = 0;
      vi.spyOn(axios, 'post').mockImplementation(async (url: string) => {
        if (url.includes('/auth/refresh')) {
          refreshCount++;
          // { data } 壳（契约驱动批次 6/7）
          return { data: { data: { accessToken: 'new-token', refreshToken: 'new-refresh' } } } as AxiosResponse;
        }
        throw new Error('unexpected post');
      });

      // Fire two requests concurrently
      const [res1, res2] = await Promise.all([
        api.get('/tasks'),
        api.get('/agents'),
      ]);

      expect(res1.data.ok).toBeDefined();
      expect(res2.data.ok).toBeDefined();
      // Only one refresh call should have been made
      expect(refreshCount).toBe(1);
    });
  });

  describe('refreshToken export', () => {
    it('is exported', async () => {
      const { refreshToken } = await import('../index.js');
      expect(typeof refreshToken).toBe('function');
    });

    it('calls POST /auth/refresh with refreshToken param and returns tokens', async () => {
      const { refreshToken } = await import('../index.js');

      const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
        data: { data: { accessToken: 'new-access', refreshToken: 'new-refresh' } },
      } as AxiosResponse);

      const result = await refreshToken('my-refresh-token');

      expect(postSpy).toHaveBeenCalledWith(
        expect.stringContaining('/auth/refresh'),
        { refreshToken: 'my-refresh-token' }
      );
      expect(result).toEqual({ accessToken: 'new-access', refreshToken: 'new-refresh' });
    });

    it('retries a consumed token conflict with the latest credentials from another tab', async () => {
      setAuthStorage('old-access', 'old-refresh');
      const { refreshToken } = await import('../index.js');

      const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (url: string, data?: unknown) => {
        const value = (data as { refreshToken: string }).refreshToken;
        if (value === 'old-refresh') {
          setAuthStorage('new-access', 'new-refresh');
          const error = new Error('Already rotated') as AxiosError;
          error.response = { status: 409, data: { error: { code: 'CONFLICT' } } };
          throw error;
        }
        return {
          data: { data: { accessToken: 'new-access', refreshToken: 'new-refresh' } },
        } as AxiosResponse;
      });

      await expect(refreshToken('old-refresh')).resolves.toEqual({
        accessToken: 'new-access', refreshToken: 'new-refresh',
      });
      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenLastCalledWith(
        expect.stringContaining('/auth/refresh'),
        { refreshToken: 'old-refresh' },
      );
    });

    it('uses standalone axios, not the api instance', async () => {
      const { api, refreshToken } = await import('../index.js');

      // If refreshToken went through the api instance, this adapter would run
      const adapterSpy = vi.fn();
      api.defaults.adapter = adapterSpy;

      vi.spyOn(axios, 'post').mockResolvedValue({
        data: { data: { accessToken: 'a', refreshToken: 'b' } },
      } as AxiosResponse);

      await refreshToken('token');

      expect(adapterSpy).not.toHaveBeenCalled();
    });
  });
});
