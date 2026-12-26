import { ApiError, JobFailedError } from '@opentranscription/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { describeError } from './errorMessage.js';

describe('describeError', () => {
  it('prints an ordinary error as its message', () => {
    expect(describeError(new Error('No such file: a.mp3'))).toBe(
      'No such file: a.mp3'
    );
  });

  it('never prints a non-Error value', () => {
    expect(describeError('boom')).toBe('Something went wrong.');
  });

  it('tells the user what a refused payment costs and where to add credits', () => {
    const error = new ApiError(
      'Outstanding balance. Please add credits to continue.',
      402,
      'NEGATIVE_BALANCE',
      {
        balance_credits: -12.35,
        required_credits: 75.5,
        checkout_url: 'https://opentranscription.io/settings/billing',
      }
    );

    expect(describeError(error)).toBe(
      [
        'Outstanding balance. Please add credits to continue.',
        'Balance: -$0.12. This request needs $0.76.',
        'Add credits (sign in on the web): https://opentranscription.io/settings/billing',
      ].join('\n')
    );
  });

  it('says when free minutes come back', () => {
    const error = new ApiError(
      'Free minutes exhausted.',
      402,
      'FREE_MINUTES_EXHAUSTED',
      {
        balance_credits: 0,
        required_credits: 30,
        checkout_url: 'https://opentranscription.io/settings/billing',
        reset_at: '2026-10-01T00:00:00.000Z',
      }
    );

    expect(describeError(error)).toContain('Free minutes reset on 2026-10-01.');
  });

  it('prints a 402 without payment details as the message alone', () => {
    const error = new ApiError(
      'Insufficient credits.',
      402,
      'INSUFFICIENT_CREDITS'
    );

    expect(describeError(error)).toBe('Insufficient credits.');
  });

  it('tells the user to sign in again when the key is refused', () => {
    const message = describeError(
      new ApiError('API key has been revoked', 401)
    );

    expect(message).toContain('API key has been revoked. Run `ot login`');
    expect(message).toContain('ot login --org <id>');
  });

  it('does not blame the sign-in when storage refuses the upload', () => {
    const message = describeError(
      new ApiError('Upload failed', 401, 'upload_failed')
    );

    expect(message).toContain('upload failed (HTTP 401)');
    expect(message).not.toContain('ot login');
  });

  it('lists the accepted formats when the file type is refused', () => {
    expect(
      describeError(new ApiError('Unsupported file format', 400))
    ).toContain('Use mp3');
  });

  it('includes the code of a failed job', () => {
    const error = new JobFailedError({
      id: 'job-1',
      status: 'failed',
      error: 'Could not decode the audio.',
      error_code: 'unsupported_audio',
    });

    expect(describeError(error)).toBe(
      'Could not decode the audio. (unsupported_audio)'
    );
  });

  it('explains a connection failure instead of "fetch failed"', () => {
    const cause = Object.assign(new Error('getaddrinfo'), {
      code: 'ENOTFOUND',
    });
    const message = describeError(new TypeError('fetch failed', { cause }));

    expect(message).toContain('Could not reach OpenTranscription (ENOTFOUND)');
    expect(describeError(new TypeError('fetch failed'))).toContain(
      'network error'
    );
  });
});

describe('describeError with OT_API_KEY set', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('points a refused key at the variable, or at the --org sign-in', () => {
    vi.stubEnv('OT_API_KEY', 'ot_env_key');

    const text = describeError(new ApiError('Invalid API key', 401));

    expect(text).toContain('OT_API_KEY');
    expect(text).toContain('ot login --org <id>');
    expect(text).not.toContain('ot_env_key');
  });
});

describe('describeError on a reply that was cut off', () => {
  it('is reported as a connection problem', () => {
    expect(describeError(new TypeError('terminated'))).toContain(
      'Could not reach OpenTranscription'
    );
  });
});
