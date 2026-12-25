import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ApiError, JobFailedError } from '@opentranscription/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveCredential } from '../credentials.js';
import { transcribe } from './transcribe.js';

let dir: string;
let audio: string;
let lines: string[];
const log = (line: string) => lines.push(line);
let notes: string[];
const progress = (line: string) => notes.push(line);

const segments = [
  { start: 0, end: 4, text: 'Welcome to the show.', speaker: 'A' },
  { start: 4, end: 9, text: 'Glad to be here.', speaker: 'B' },
];

const fakeClient = (over: Record<string, unknown> = {}) => ({
  transcribe: vi.fn(async (_input: Record<string, unknown>) => ({
    id: 'job-1',
    status: 'queued',
  })),
  waitForJob: vi.fn(async () => ({
    id: 'job-1',
    status: 'completed',
    model_id: 'openai/whisper-large-v3',
    duration_seconds: 9,
    transcript: { text: 'Welcome to the show. Glad to be here.', segments },
    ...over,
  })),
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ot-tr-'));
  audio = join(dir, 'interview.mp3');
  await writeFile(audio, Buffer.from([1, 2, 3]));
  await saveCredential(dir, 'org-a', {
    apiKey: 'ot_k',
    organizationName: 'Acme',
    scopes: ['transcriptions:read', 'transcriptions:write'],
  });
  lines = [];
  notes = [];
});

describe('ot transcribe', () => {
  it('writes every artifact next to the audio', async () => {
    const code = await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient() as never,
    });

    expect(code).toBe(0);
    await expect(
      readFile(join(dir, 'interview.transcript.md'), 'utf8')
    ).resolves.toContain('Welcome to the show.');
    await expect(
      readFile(join(dir, 'interview.srt'), 'utf8')
    ).resolves.toContain('00:00:00,000 --> 00:00:04,000');
    await expect(
      readFile(join(dir, 'interview.vtt'), 'utf8')
    ).resolves.toContain('WEBVTT');
    await expect(
      readFile(join(dir, 'interview.json'), 'utf8')
    ).resolves.toContain('job-1');
  });

  it('labels speakers in the markdown when the model diarized', async () => {
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient() as never,
    });

    const md = await readFile(join(dir, 'interview.transcript.md'), 'utf8');
    expect(md).toContain('**A**');
    expect(md).toContain('**B**');
  });

  it('writes plain prose when the model did not diarize', async () => {
    const plain = [{ start: 0, end: 4, text: 'Just one voice.' }];
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient({
        transcript: { text: 'Just one voice.', segments: plain },
      }) as never,
    });

    const md = await readFile(join(dir, 'interview.transcript.md'), 'utf8');
    expect(md).not.toContain('**');
  });

  /**
   * The point of the whole output contract: a short transcript is cheap to hand
   * back, a long one is not, and the caller should never have to ask.
   */
  it('returns the transcript inline when it is short', async () => {
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient() as never,
    });

    expect(lines.join('\n')).toContain('Welcome to the show.');
  });

  it('returns a receipt with paths instead of a long transcript', async () => {
    const long = 'word '.repeat(20_000);
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient({
        transcript: {
          text: long,
          segments: [{ start: 0, end: 3600, text: long, speaker: 'A' }],
        },
      }) as never,
    });

    const output = lines.join('\n');
    expect(output).not.toContain(long);
    expect(output).toContain('interview.transcript.md');
  });

  /**
   * The gate's verdict has to come from THIS command, not only from `ot show`:
   * an agent that transcribes and reads the inline text never runs `ot show`,
   * and would hand a flagged transcript on as if it were fine.
   */
  it('opens with the quality warning before an inline transcript', async () => {
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient({
        metadata: {
          quality_warning: {
            tier: 'sparse',
            billable: false,
            reasonCode: 'low_word_density',
            wordsPerMinute: 3,
          },
        },
      }) as never,
    });

    expect(lines[0]).toMatch(/^Warning:/);
    expect(lines[0]).toContain('sparse');
    expect(lines[0]).toContain('3 words/min');
    expect(lines.join('\n')).toContain('Welcome to the show.');
  });

  it('still writes the artifacts and explains an empty flagged result', async () => {
    const code = await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient({
        transcript: { text: '', segments: [] },
        metadata: {
          quality_warning: {
            tier: 'empty',
            billable: false,
            reasonCode: 'empty_transcript',
          },
        },
      }) as never,
    });

    expect(code).toBe(0);
    expect(lines[0]).toContain('empty_transcript');
    expect(lines[0]).toContain('not charged');
    await expect(
      readFile(join(dir, 'interview.transcript.md'), 'utf8')
    ).resolves.toBeDefined();
  });

  it('refuses before uploading when the named org has no key', async () => {
    await expect(
      transcribe({
        file: audio,
        orgId: 'org-other',
        configDir: dir,
        log,
        progress,
        client: fakeClient() as never,
      })
    ).rejects.toThrow(/ot login --org org-other/);
  });

  it('passes the chosen model through to the API', async () => {
    const client = fakeClient();
    await transcribe({
      file: audio,
      model: 'auto/best',
      configDir: dir,
      log,
      progress,
      client: client as never,
    });

    expect(client.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'auto/best', fileName: 'interview.mp3' })
    );
  });
});

describe('ot transcribe — vocabulary', () => {
  it('splits --vocab on commas and trims each term', async () => {
    const client = fakeClient();

    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      vocab: 'Kubernetes, Grafana ,Postgres',
      client: client as never,
    });

    expect(client.transcribe.mock.calls[0]![0]).toMatchObject({
      customWords: ['Kubernetes', 'Grafana', 'Postgres'],
    });
  });

  it('drops empty terms from a trailing or doubled comma', async () => {
    const client = fakeClient();

    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      vocab: 'Kubernetes,,Grafana,',
      client: client as never,
    });

    expect(client.transcribe.mock.calls[0]![0]).toMatchObject({
      customWords: ['Kubernetes', 'Grafana'],
    });
  });

  it('passes a saved list id through untouched', async () => {
    const client = fakeClient();

    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      vocabList: '3f1c9a2e-0000-4000-8000-000000000001',
      client: client as never,
    });

    expect(client.transcribe.mock.calls[0]![0]).toMatchObject({
      vocabularyListId: '3f1c9a2e-0000-4000-8000-000000000001',
    });
  });

  it('sends no vocabulary keys at all when neither flag is given', async () => {
    const client = fakeClient();

    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: client as never,
    });

    const sent = client.transcribe.mock.calls[0]![0];
    expect(sent).not.toHaveProperty('customWords');
    expect(sent).not.toHaveProperty('vocabularyListId');
  });
});

/**
 * `readFile` used to be unguarded, so a wrong path printed `ENOENT: no such
 * file or directory, open '...'` and a folder printed `EISDIR: illegal
 * operation on a directory, read`. Neither is a sentence a person, or an agent
 * reading the transcript, can act on without knowing errno names.
 */
describe('ot transcribe — unreadable input', () => {
  it('names the missing file instead of printing ENOENT', async () => {
    const missing = join(dir, 'nope.mp3');
    const client = fakeClient();

    await expect(
      transcribe({
        file: missing,
        configDir: dir,
        log,
        progress,
        client: client as never,
      })
    ).rejects.toThrow(`No such file: ${missing}`);
    expect(client.transcribe).not.toHaveBeenCalled();
  });

  it('declines word timing only when --no-word-timestamps was passed', async () => {
    const off = fakeClient();
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      noWordTimestamps: true,
      client: off as never,
    });

    expect(off.transcribe.mock.calls[0]![0]).toMatchObject({
      wordTimestamps: false,
    });

    const silent = fakeClient();
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: silent as never,
    });

    // Not `wordTimestamps: true` — the server default is on, and saying so
    // explicitly would narrow the router's candidate models for nobody.
    expect(silent.transcribe.mock.calls[0]![0]).not.toHaveProperty(
      'wordTimestamps'
    );
  });

  it('creates a missing --out folder', async () => {
    const outDir = join(dir, 'new', 'transcripts');

    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      outDir,
      client: fakeClient() as never,
    });

    await expect(
      readFile(join(outDir, 'interview.transcript.md'), 'utf8')
    ).resolves.toContain('Welcome to the show.');
  });

  it('stops before uploading when --out cannot be a folder', async () => {
    const client = fakeClient();

    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        outDir: audio,
        client: client as never,
      })
    ).rejects.toThrow(`Cannot create the output folder ${audio}`);
    expect(client.transcribe).not.toHaveBeenCalled();
  });

  it('says a folder is a folder instead of printing EISDIR', async () => {
    const client = fakeClient();

    await expect(
      transcribe({ file: dir, configDir: dir, log, client: client as never })
    ).rejects.toThrow(`${dir} is a folder. Pass an audio file.`);
    expect(client.transcribe).not.toHaveBeenCalled();
  });
});

describe('ot transcribe — while waiting and after', () => {
  it('reports the job id before waiting, apart from the result', async () => {
    const client = fakeClient();
    client.waitForJob.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });

    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        client: client as never,
      })
    ).rejects.toThrow();

    expect(notes.join('\n')).toContain('job-1');
    expect(notes.at(-1)).toContain('ot show job-1');
    expect(lines).toEqual([]);
  });

  it.each([
    ['a lost reply', new TypeError('fetch failed'), true],
    ['a server error', new ApiError('Bad gateway', 502), true],
    ['an unreadable reply', new ApiError('Expected JSON', 201), true],
    ['a refusal', new ApiError('Insufficient credits', 402), false],
    ['a failed upload', new ApiError('x', 503, 'upload_failed'), false],
  ])('after %s, says whether a job may exist', async (_name, error, warns) => {
    const client = fakeClient();
    client.transcribe.mockImplementation(async () => {
      throw error;
    });

    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        client: client as never,
      })
    ).rejects.toBe(error);

    expect(notes.join('\n').includes('ot jobs')).toBe(warns);
  });

  it('does not call a failed job still running', async () => {
    const client = fakeClient();
    client.waitForJob.mockImplementation(async () => {
      throw new JobFailedError({ id: 'job-1', status: 'failed' });
    });

    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        client: client as never,
      })
    ).rejects.toThrow(JobFailedError);

    expect(notes.join('\n')).not.toContain('still running');
  });

  it('fails a cancelled job and writes no empty transcript', async () => {
    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        client: fakeClient({ status: 'cancelled', transcript: null }) as never,
      })
    ).rejects.toThrow(/cancelled.*job-1/);

    await expect(
      readFile(join(dir, 'interview.transcript.md'), 'utf8')
    ).rejects.toThrow();
  });

  it('refuses an empty file before uploading', async () => {
    await writeFile(audio, '');
    const client = fakeClient();

    await expect(
      transcribe({
        file: audio,
        configDir: dir,
        log,
        progress,
        client: client as never,
      })
    ).rejects.toThrow('is empty');
    expect(client.transcribe).not.toHaveBeenCalled();
  });

  it('puts the job id on the receipt, for `ot show`', async () => {
    const long = 'word '.repeat(20_000);
    await transcribe({
      file: audio,
      configDir: dir,
      log,
      progress,
      client: fakeClient({
        transcript: {
          text: long,
          segments: [{ start: 0, end: 9, text: long }],
        },
      }) as never,
    });

    expect(lines.join('\n')).toMatch(/^job +job-1$/m);
  });
});
