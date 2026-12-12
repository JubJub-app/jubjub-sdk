import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient } from '../src/api/ApiClient';
import {
  hourlyLimitMessage,
  isHourlyLimitError,
  parseHourlyLimit,
} from '../src/streamingErrors';
import { segmentOutcome } from '../src/sessionLifecycle';

// 2.6.0: playback info carries the viewer token when one is held, the
// hourly spending limit is read and worded, and a session the backend
// replaced or stopped at the limit is not metered further.

const g = globalThis as any;

function withFetch<T>(impl: (url: string, init?: any) => Promise<any>, run: () => Promise<T>): Promise<T> {
  const prev = g.fetch;
  g.fetch = impl;
  return run().finally(() => {
    g.fetch = prev;
  });
}

function jsonResponse(status: number, body: unknown) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

const INFO = { content_id: 'cnt_1', price_per_minute_usdc: 0.005, playback_grant: 'jjg_x' };

test('playback info is fetched with the viewer token when one is held', async () => {
  const api = new ApiClient('https://api.example.test/');
  api.setSessionToken('jj_viewer');
  const calls: Array<{ url: string; init: any }> = [];
  await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, INFO);
    },
    () => api.getPlaybackInfo('cnt_1'),
  );
  assert.equal(calls[0].url, 'https://api.example.test/v2/public/contents/cnt_1/playback-info');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer jj_viewer');
});

test('playback info without a token sends no headers, as before', async () => {
  const api = new ApiClient('https://api.example.test/');
  const calls: Array<{ url: string; init: any }> = [];
  await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, INFO);
    },
    () => api.getPlaybackInfo('cnt_1'),
  );
  assert.equal(calls[0].init, undefined);
});

test('a 429 hourly limit on session open is typed with its wait', async () => {
  const api = new ApiClient('https://api.example.test/');
  api.setSessionToken('jj_viewer');
  const body = {
    detail: {
      reason: 'hourly_cap_reached',
      message: 'This wallet has reached its hourly spending limit for paid viewing.',
      retry_after_seconds: 600,
    },
  };
  await assert.rejects(
    withFetch(async () => jsonResponse(429, body), () => api.createStreamingSession('cnt_1', '0xabc', 'jjg_x')),
    (err: unknown) => isHourlyLimitError(err) && err.retryAfterSeconds === 600,
  );
});

test('a 429 that is not the hourly limit is not read as one', () => {
  assert.equal(parseHourlyLimit(429, JSON.stringify({ detail: 'Too many streaming sessions started recently.' })), null);
  assert.equal(parseHourlyLimit(409, JSON.stringify({ detail: { reason: 'hourly_cap_reached' } })), null);
});

test('the hourly limit message names the wait in minutes', () => {
  assert.match(hourlyLimitMessage(600).sub, /about 10 minutes/);
  assert.match(hourlyLimitMessage(null).sub, /try again later/);
  assert.equal(hourlyLimitMessage(61).title, 'Hourly spending limit reached');
});

test('a replaced or limit-stopped session is not metered further, even while settling', () => {
  for (const end_reason of ['replaced', 'hourly_cap_reached']) {
    assert.equal(segmentOutcome({ status: 'closed', end_reason } as any), 'closed');
    assert.equal(segmentOutcome({ status: 'active', end_reason } as any), 'closed');
  }
  assert.equal(segmentOutcome({ status: 'closed', end_reason: 'cap_reached' } as any), 'rollover');
});
