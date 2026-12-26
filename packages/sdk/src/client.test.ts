import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  ApiError,
  type CatalogModel,
  type Job,
  OpenTranscription,
  type QualityWarning,
} from './client.js';

/**
 * Checked by `tsc -p tsconfig.tests.json`, not at runtime. The published spec
 * grew these fields on 2026-09-04; a hand-written type that leaves them under
 * the index signature hands every consumer `unknown` and hides the contract.
 */
describe('catalog and job types follow the published spec', () => {
  it('types the model lifecycle and its successor', () => {
    expectTypeOf<CatalogModel['lifecycle']>().toEqualTypeOf<
      'active' | 'deprecated' | undefined
    >();
    expectTypeOf<CatalogModel['successor_model_id']>().toEqualTypeOf<
      string | null | undefined
    >();
  });

  it('types optional mode pricing and provider retention', () => {
    type Pricing = NonNullable<CatalogModel['pricing']>;
    type Provider = NonNullable<CatalogModel['provider']>;

    expectTypeOf<Pricing['realtime_cost_per_second']>().toEqualTypeOf<
      number | null | undefined
    >();
    expectTypeOf<Pricing['multilingual_cost_per_second']>().toEqualTypeOf<
      number | null | undefined
    >();
    expectTypeOf<
      Pricing['realtime_multilingual_cost_per_second']
    >().toEqualTypeOf<number | null | undefined>();
    expectTypeOf<Provider['data_retention']>().toEqualTypeOf<
      'none' | '30d' | 'custom' | 'unpublished' | null | undefined
    >();
    expectTypeOf({ cost_per_second: 1, currency: 'USD' }).toExtend<Pricing>();
    expectTypeOf({ id: 'provider-1', name: 'Provider' }).toExtend<Provider>();
  });

  it('types the reserved quality_warning metadata key', () => {
    expectTypeOf<QualityWarning['tier']>().toEqualTypeOf<
      'empty' | 'sparse' | 'language_mismatch'
    >();
    expectTypeOf<QualityWarning['billable']>().toEqualTypeOf<boolean>();
    expectTypeOf<QualityWarning['languagePinned']>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<
      NonNullable<Job['metadata']>['quality_warning']
    >().toEqualTypeOf<QualityWarning | undefined>();
  });
});

type Call = { url: string; init: RequestInit | undefined };

/**
 * A fetch double that answers by URL. Every test asserts on `calls`, because the
 * ORDER and the SHAPE of the three-step upload is the contract — a client that
 * gets the steps right but attaches the wrong credential to the storage PUT is
 * broken in a way a status-code assertion would not catch.
 */
const stubFetch = (
  routes: Record<string, () => Response>
): { fetch: typeof fetch; calls: Call[] } => {
  const calls: Call[] = [];
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit
  ) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url, init });
    const key = Object.keys(routes).find((r) => url.includes(r));
    if (!key) throw new Error(`unstubbed request: ${url}`);
    return routes[key]!();
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const client = (fetchImpl: typeof fetch) =>
  new OpenTranscription({
    apiKey: 'ot_test',
    baseUrl: 'https://api.test',
    fetch: fetchImpl,
  });

describe('transcribe', () => {
  it('runs the three-step upload in order', async () => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'org/abc.mp3',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'job-1', status: 'queued' }),
    });

    const job = await client(fetch).transcribe({
      file: new Uint8Array([1, 2, 3]),
      fileName: 'interview.mp3',
    });

    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/uploads',
      '/put/abc',
      '/api/v1/transcriptions',
    ]);
    expect(job.id).toBe('job-1');
  });

  it.each([
    { scenario: 'retries a failed inspection', failures: 1, waits: [500] },
    {
      scenario: 'surfaces the error when retries are exhausted',
      failures: 3,
      waits: [500, 1000],
      error: 'audio_inspection_unavailable',
    },
    {
      scenario: 'does not retry a different 503 error',
      failures: 1,
      waits: [],
      error: 'service_unavailable',
    },
  ])(
    '$scenario without repeating the upload',
    async ({ failures, waits, error }) => {
      const sleeps: number[] = [];
      let attempts = 0;
      const { fetch, calls } = stubFetch({
        '/api/v1/uploads': () =>
          json({
            upload_url: 'https://storage.test/put/abc',
            file_path: 'org/abc.mp3',
          }),
        'storage.test': () => new Response(null, { status: 200 }),
        '/api/v1/transcriptions': () =>
          ++attempts <= failures
            ? json({ error: error ?? 'audio_inspection_unavailable' }, 503)
            : json({ id: 'job-1', status: 'uploaded' }),
      });
      const ot = new OpenTranscription({
        apiKey: 'ot_test',
        baseUrl: 'https://api.test',
        fetch,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      const result = ot.transcribe({
        file: new Uint8Array([1]),
        fileName: 'a.mp3',
        model: 'auto/best',
      });

      if (error) {
        await expect(result).rejects.toMatchObject({
          name: 'ApiError',
          message: error,
          status: 503,
          code: undefined,
          payment: undefined,
        });
      } else {
        await expect(result).resolves.toEqual({
          id: 'job-1',
          status: 'uploaded',
        });
      }
      expect(sleeps).toEqual(waits);
      expect(
        calls.map((c) => [c.init?.method, new URL(c.url).pathname])
      ).toEqual([
        ['POST', '/api/v1/uploads'],
        ['PUT', '/put/abc'],
        ...Array.from({ length: waits.length + 1 }, () => [
          'POST',
          '/api/v1/transcriptions',
        ]),
      ]);
      for (const call of calls.slice(2)) {
        expect(JSON.parse(call.init!.body as string)).toEqual({
          file_path: 'org/abc.mp3',
          model: 'auto/best',
        });
      }
    }
  );

  it('sends the file_path the API handed back, not a path it invented', async () => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'org-9/xyz.mp3',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'job-1', status: 'queued' }),
    });

    await client(fetch).transcribe({
      file: new Uint8Array([1]),
      fileName: 'a.mp3',
      model: 'auto/best',
    });

    const body = JSON.parse(calls[2]!.init!.body as string);
    expect(body.file_path).toBe('org-9/xyz.mp3');
    expect(body.model).toBe('auto/best');
  });

  it('sends .oga as audio/ogg, since the API refuses an unknown type', async () => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'p.oga',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'j', status: 'queued' }),
    });

    await client(fetch).transcribe({
      file: new Uint8Array([1]),
      fileName: 'voice.oga',
    });

    expect(JSON.parse(calls[0]!.init!.body as string).mime_type).toBe(
      'audio/ogg'
    );
  });

  /**
   * The upload route requires file_name, file_size and mime_type, and answers a
   * bare "Validation error" when any is missing or renamed. Nothing in a mocked
   * happy path notices that, so the field names are pinned here.
   */
  it('sends exactly the fields the upload route requires', async () => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'p.mp3',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'j', status: 'queued' }),
    });

    await client(fetch).transcribe({
      file: new Uint8Array([1, 2, 3, 4, 5]),
      fileName: 'a.mp3',
    });

    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({
      file_name: 'a.mp3',
      file_size: 5,
      mime_type: 'audio/mpeg',
    });
  });

  /**
   * The upload URL is already signed. Attaching the API key to it would send a
   * live credential to a host that never needs it, and storage would reject or
   * ignore it either way.
   */
  it('never sends the API key to the storage host', async () => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'p.mp3',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'j', status: 'queued' }),
    });

    await client(fetch).transcribe({
      file: new Uint8Array([1]),
      fileName: 'a.mp3',
    });

    const storagePut = calls[1]!;
    const headers = new Headers(storagePut.init?.headers);
    expect(headers.get('authorization')).toBeNull();

    const apiCall = calls[0]!;
    expect(new Headers(apiCall.init?.headers).get('authorization')).toBe(
      'Bearer ot_test'
    );
  });

  it('surfaces the API error rather than a generic failure', async () => {
    const { fetch } = stubFetch({
      '/api/v1/uploads': () =>
        json(
          { error: 'Free minutes exhausted.', code: 'FREE_MINUTES_EXHAUSTED' },
          402
        ),
    });

    await expect(
      client(fetch).transcribe({ file: new Uint8Array([1]), fileName: 'a.mp3' })
    ).rejects.toMatchObject({ status: 402, code: 'FREE_MINUTES_EXHAUSTED' });
  });

  it('carries the 402 payment details a caller needs to send the user to add credits', async () => {
    const { fetch } = stubFetch({
      '/api/v1/uploads': () =>
        json(
          {
            error: 'Outstanding balance. Please add credits to continue.',
            code: 'NEGATIVE_BALANCE',
            balance_credits: -12.35,
            required_credits: 75.5,
            checkout_url:
              'https://opentranscription.io/settings/billing?credits=800',
          },
          402
        ),
    });

    const error = await client(fetch)
      .transcribe({ file: new Uint8Array([1]), fileName: 'a.mp3' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).payment).toEqual({
      balance_credits: -12.35,
      required_credits: 75.5,
      checkout_url: 'https://opentranscription.io/settings/billing?credits=800',
    });
  });

  it('passes reset_at through when free minutes ran out', async () => {
    const { fetch } = stubFetch({
      '/api/v1/uploads': () =>
        json(
          {
            error: 'Free minutes exhausted.',
            code: 'FREE_MINUTES_EXHAUSTED',
            balance_credits: 0,
            required_credits: 30,
            checkout_url: 'https://opentranscription.io/settings/billing',
            reset_at: '2026-10-01T00:00:00.000Z',
          },
          402
        ),
    });

    await expect(
      client(fetch).transcribe({ file: new Uint8Array([1]), fileName: 'a.mp3' })
    ).rejects.toMatchObject({
      payment: { reset_at: '2026-10-01T00:00:00.000Z' },
    });
  });

  it('leaves payment undefined when a 402 predates the payment fields', async () => {
    const { fetch } = stubFetch({
      '/api/v1/uploads': () =>
        json(
          { error: 'Insufficient credits.', code: 'INSUFFICIENT_CREDITS' },
          402
        ),
    });

    const error = await client(fetch)
      .transcribe({ file: new Uint8Array([1]), fileName: 'a.mp3' })
      .catch((caught: unknown) => caught);

    expect((error as ApiError).payment).toBeUndefined();
  });
});

describe('rate limiting', () => {
  /**
   * The free tier allows 10 requests a minute, which one `ot transcribe` can
   * reach on its own: uploads, transcriptions, then a poll every couple of
   * seconds. Surfacing that to the agent as a failure would be blaming the user
   * for the client's own pacing.
   */
  it('waits and retries instead of failing on a 429', async () => {
    const sleeps: number[] = [];
    let attempt = 0;
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () => {
        attempt += 1;
        return attempt === 1
          ? new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
              status: 429,
              headers: { 'retry-after': '2' },
            })
          : json({ id: 'job-1', status: 'completed' });
      },
    });

    const ot = new OpenTranscription({
      apiKey: 'ot_test',
      baseUrl: 'https://api.test',
      fetch,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });

    await expect(ot.getJob('job-1')).resolves.toMatchObject({
      status: 'completed',
    });
    expect(sleeps).toEqual([2000]);
  });

  it('gives up rather than retrying forever', async () => {
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () =>
        new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
          status: 429,
          headers: { 'retry-after': '1' },
        }),
    });

    const ot = new OpenTranscription({
      apiKey: 'ot_test',
      baseUrl: 'https://api.test',
      fetch,
      sleep: async () => {},
    });

    await expect(ot.getJob('job-1')).rejects.toMatchObject({ status: 429 });
  });
});

describe('non-JSON responses', () => {
  /**
   * A `baseUrl` with a locale prefix (`https://opentranscription.io/en`) makes
   * the server answer every API path with a 200 HTML page. Swallowing the parse
   * failure returned `{}` typed as the caller's `T`, so `listModels()` came
   * back empty and `getJob()` had no `status`, with nothing to explain why.
   */
  it('rejects a 2xx that is not JSON instead of returning an empty object', async () => {
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () =>
        new Response('<!doctype html><html><body>home</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });

    const error = await client(fetch)
      .getJob('job-1')
      .then(
        () => {
          throw new Error('resolved');
        },
        (e: unknown) => e
      );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 200 });
    expect((error as ApiError).message).toContain('text/html');
    expect((error as ApiError).message).toContain('200');
    expect((error as ApiError).message).toContain(
      'https://api.test/api/v1/transcriptions/job-1'
    );
  });

  it('still turns a non-JSON error body into an ApiError from the status', async () => {
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () =>
        new Response('<html>Internal Server Error</html>', {
          status: 500,
          statusText: 'Internal Server Error',
          headers: { 'content-type': 'text/html' },
        }),
    });

    const error = await client(fetch)
      .getJob('job-1')
      .then(
        () => {
          throw new Error('resolved');
        },
        (e: unknown) => e
      );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 500, code: undefined });
  });
});

describe('waitForJob', () => {
  it('polls until the job reaches a terminal status', async () => {
    let n = 0;
    const { fetch, calls } = stubFetch({
      '/api/v1/transcriptions/job-1': () => {
        n += 1;
        return json({
          id: 'job-1',
          status: n < 3 ? 'processing' : 'completed',
        });
      },
    });

    const job = await client(fetch).waitForJob('job-1', { pollIntervalMs: 0 });

    expect(job.status).toBe('completed');
    expect(calls).toHaveLength(3);
  });

  /**
   * `error_code` only became available on the read routes in a1b571be. Before
   * that a client had to parse prose, which is exactly what this surfaces so the
   * CLI never has to.
   */
  it('rejects a failed job with its machine-readable code', async () => {
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () =>
        json({
          id: 'job-1',
          status: 'failed',
          error: 'The audio file could not be decoded.',
          error_code: 'AUDIO_DECODE_FAILED',
        }),
    });

    await expect(
      client(fetch).waitForJob('job-1', { pollIntervalMs: 0 })
    ).rejects.toMatchObject({
      code: 'AUDIO_DECODE_FAILED',
      message: 'The audio file could not be decoded.',
    });
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () => {
        controller.abort();
        return json({ id: 'job-1', status: 'processing' });
      },
    });

    await expect(
      client(fetch).waitForJob('job-1', {
        pollIntervalMs: 0,
        signal: controller.signal,
      })
    ).rejects.toThrow(/abort/i);
  });
});

describe('transcribe parameters', () => {
  /** Runs a transcribe and returns the JSON body sent to POST /transcriptions. */
  const bodySentFor = async (
    input: Omit<
      Parameters<OpenTranscription['transcribe']>[0],
      'file' | 'fileName'
    >
  ): Promise<Record<string, unknown>> => {
    const { fetch, calls } = stubFetch({
      '/api/v1/uploads': () =>
        json({
          upload_url: 'https://storage.test/put/abc',
          file_path: 'org/abc.mp3',
        }),
      'storage.test': () => new Response(null, { status: 200 }),
      '/api/v1/transcriptions': () => json({ id: 'job-1', status: 'queued' }),
    });

    await client(fetch).transcribe({
      file: new Uint8Array([1]),
      fileName: 'a.mp3',
      ...input,
    });

    const create = calls.at(-1)!;
    return JSON.parse(create.init!.body as string) as Record<string, unknown>;
  };

  it('sends inline custom vocabulary as custom_words', async () => {
    const body = await bodySentFor({
      model: 'assemblyai/best',
      customWords: ['Kubernetes', 'Grafana', 'Postgres'],
    });

    expect(body.custom_words).toEqual(['Kubernetes', 'Grafana', 'Postgres']);
  });

  it('sends a saved vocabulary list as vocabulary_list_id', async () => {
    const body = await bodySentFor({
      vocabularyListId: '3f1c9a2e-0000-4000-8000-000000000001',
    });

    expect(body.vocabulary_list_id).toBe(
      '3f1c9a2e-0000-4000-8000-000000000001'
    );
  });

  it('sends a model fallback chain as models', async () => {
    const body = await bodySentFor({
      models: ['deepgram/nova-3', 'openai/whisper-large-v3'],
    });

    expect(body.models).toEqual(['deepgram/nova-3', 'openai/whisper-large-v3']);
    expect(body).not.toHaveProperty('model');
  });

  it('maps every camelCase option to its snake_case API field', async () => {
    const body = await bodySentFor({
      webhookUrl: 'https://example.com/hook',
      codeSwitching: true,
      codeSwitchingConfidenceThreshold: 0.7,
      customModelId: '3f1c9a2e-0000-4000-8000-000000000002',
      useOwnKey: true,
      title: 'Board meeting',
      metadata: { case_id: 'A-17' },
    });

    expect(body).toMatchObject({
      webhook_url: 'https://example.com/hook',
      code_switching: true,
      code_switching_confidence_threshold: 0.7,
      custom_model_id: '3f1c9a2e-0000-4000-8000-000000000002',
      use_own_key: true,
      title: 'Board meeting',
      metadata: { case_id: 'A-17' },
    });
  });

  it('omits options the caller did not give rather than sending nulls', async () => {
    const body = await bodySentFor({ model: 'auto/best' });

    expect(Object.keys(body).sort()).toEqual(['file_path', 'model']);
  });

  it('sends false and null, which mean something different from omitted', async () => {
    // `diarization: false` forces it OFF on a model that would default it on,
    // and `audio_retention_days: null` means retain indefinitely. Dropping
    // either as falsy would silently apply the opposite policy.
    const body = await bodySentFor({
      model: 'auto/best',
      diarization: false,
      audioRetentionDays: null,
    });

    expect(body.diarization).toBe(false);
    expect(body.audio_retention_days).toBeNull();
  });

  it('declines word timing with word_timestamps: false', async () => {
    // The API defaults this ON, so `false` is the only value worth sending —
    // and it has to survive the same falsy-drop that would turn "do not store
    // word timing" back into storing it.
    const body = await bodySentFor({
      model: 'auto/best',
      wordTimestamps: false,
    });

    expect(body.word_timestamps).toBe(false);
  });

  it('says nothing about word timing when the caller did not ask', async () => {
    const body = await bodySentFor({ model: 'auto/best' });

    expect(body).not.toHaveProperty('word_timestamps');
  });
});

describe('waitForJob', () => {
  it('waits with the injected sleep, not the real clock', async () => {
    const waits: number[] = [];
    let polls = 0;

    const { fetch } = stubFetch({
      '/api/v1/transcriptions/job-1': () => {
        polls += 1;
        return json({
          id: 'job-1',
          status: polls < 3 ? 'processing' : 'completed',
        });
      },
    });

    const job = await new OpenTranscription({
      apiKey: 'ot_test',
      baseUrl: 'https://api.test',
      fetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).waitForJob('job-1', { pollIntervalMs: 30_000 });

    expect(job.status).toBe('completed');
    expect(waits).toEqual([30_000, 30_000]);
  });

  /** Answers each poll in turn; an Error is thrown as `fetch` would. */
  const waitWith = async (answers: (Error | (() => Response))[]) => {
    const waits: number[] = [];
    const seen: string[] = [];
    const job = new OpenTranscription({
      apiKey: 'ot_test',
      baseUrl: 'https://api.test',
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
        const answer = answers[Math.min(seen.length, answers.length) - 1]!;
        if (answer instanceof Error) throw answer;
        return answer();
      }) as typeof fetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).waitForJob('job-1', { pollIntervalMs: 7 });
    return { result: await job.catch((e: unknown) => e), waits, seen };
  };
  const dropped = new TypeError('fetch failed');
  const status = (value: string) => () => json({ id: 'job-1', status: value });
  const cutOff = () =>
    new Response(
      new ReadableStream({
        start: (c) => c.error(new TypeError('terminated')),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  it('survives dropped connections, cut-off bodies and 5xx', async () => {
    const { result, waits, seen } = await waitWith([
      dropped,
      cutOff,
      () => json({ error: 'Bad gateway' }, 502),
      status('processing'),
      dropped,
      status('completed'),
    ]);

    expect(result).toMatchObject({ status: 'completed' });
    // The count starts again after an answer, so the second drop waits 1 s.
    expect(waits).toEqual([1_000, 2_000, 4_000, 7, 1_000]);
    expect(new Set(seen)).toEqual(
      new Set(['GET /api/v1/transcriptions/job-1'])
    );
  });

  it('gives up with the original error after about a minute', async () => {
    const { result, waits } = await waitWith([dropped]);

    expect(result).toBe(dropped);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(60_000);
  });

  it('does not wait on an address that can never work', async () => {
    const waits: number[] = [];
    const job = new OpenTranscription({
      apiKey: 'ot_test',
      baseUrl: 'not a url',
      sleep: async (ms) => {
        waits.push(ms);
      },
    }).waitForJob('job-1');

    await expect(job).rejects.toThrow();
    expect(waits).toEqual([]);
  });

  it.each(['while a poll fails', 'while waiting to reconnect'])(
    'stops at once when aborted %s',
    async (when) => {
      const controller = new AbortController();
      let polls = 0;
      const job = new OpenTranscription({
        apiKey: 'ot_test',
        fetch: (async () => {
          polls += 1;
          if (when === 'while a poll fails') controller.abort();
          throw dropped;
        }) as unknown as typeof fetch,
        // Never resolves: only the abort can end this wait.
        sleep: () => {
          setTimeout(() => controller.abort(), 0);
          return new Promise(() => {});
        },
      }).waitForJob('job-1', { signal: controller.signal });

      await expect(job).rejects.toThrow('Aborted');
      expect(polls).toBe(1);
    }
  );

  it('leaves nothing listening on the signal after a reconnect', async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');
    let polls = 0;

    await new OpenTranscription({
      apiKey: 'ot_test',
      fetch: (async () => {
        polls += 1;
        if (polls < 4) throw dropped;
        return json({ id: 'job-1', status: 'completed' });
      }) as unknown as typeof fetch,
      sleep: async () => {},
    }).waitForJob('job-1', { signal });

    expect(added).toHaveBeenCalledTimes(3);
    expect(removed.mock.calls).toEqual(added.mock.calls);
  });

  it('does not retry an answer that will not change', async () => {
    const { result, waits } = await waitWith([
      () => json({ error: 'Not found' }, 404),
    ]);

    expect(result).toMatchObject({ status: 404 });
    expect(waits).toEqual([]);
  });
});
