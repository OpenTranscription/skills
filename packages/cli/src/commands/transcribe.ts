import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

import {
  ApiError,
  JobFailedError,
  OpenTranscription,
} from '@opentranscription/sdk';

import {
  defaultConfigDir,
  loadCredentials,
  resolveCredential,
} from '../credentials.js';
import { apiBaseUrl } from '../env.js';
import {
  describeWarning,
  formatSrt,
  formatVtt,
  type Segment,
  summarize,
} from '../output.js';

export type TranscribeOptions = {
  file: string;
  orgId?: string | undefined;
  model?: string | undefined;
  language?: string | undefined;
  diarize?: boolean | undefined;
  /** `true` declines word timing. Absent leaves the API default, which is on. */
  noWordTimestamps?: boolean | undefined;
  /** Comma-separated terms to bias the model toward. */
  vocab?: string | undefined;
  /** Id of a vocabulary list saved in the web app. */
  vocabList?: string | undefined;
  outDir?: string | undefined;
  configDir?: string;
  log?: (line: string) => void;
  /** Progress goes to stderr, so piping stdout still yields only the result. */
  progress?: (line: string) => void;
  /** Injected by tests so the whole command can run without a network. */
  client?: Pick<OpenTranscription, 'transcribe' | 'waitForJob'>;
};

type TranscriptPayload = {
  text?: string;
  segments?: Segment[];
};

/**
 * `--vocab "Kubernetes, Grafana"` -> `['Kubernetes', 'Grafana']`.
 *
 * Empty entries are dropped rather than sent: a trailing comma is a typo, and
 * the API rejects an empty string in the array, which would fail the whole job
 * over punctuation.
 */
const parseVocab = (raw: string): string[] =>
  raw
    .split(',')
    .map((word) => word.trim())
    .filter((word) => word.length > 0);

/**
 * The ways a path goes wrong before any money is spent. Node's errno
 * strings (`ENOENT: no such file or directory, open '...'`) are exact but not
 * sentences; the bin entry prints `error.message` as-is, so the message IS the
 * user-facing line. Anything else (EACCES, EMFILE) is rare enough to pass
 * through unchanged.
 */
const readAudio = async (file: string): Promise<Buffer> => {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`No such file: ${file}`, { cause: error });
    }
    if (code === 'EISDIR') {
      throw new Error(`${file} is a folder. Pass an audio file.`, {
        cause: error,
      });
    }
    throw error;
  }
  if (bytes.length === 0) throw new Error(`${file} is empty.`);
  return bytes;
};

/**
 * `--out` names a folder that may not exist yet. Making it before the upload
 * means a bad path stops the command while it is still free; discovering it
 * afterwards charged the user and then lost the transcript.
 */
const makeOutDir = async (dir: string): Promise<void> => {
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    throw new Error(
      `Cannot create the output folder ${dir} (${(error as NodeJS.ErrnoException).code}).`,
      { cause: error }
    );
  }
};

/**
 * Whether a failed submit could still have opened a job: the reply was lost or
 * unreadable (a 2xx that is not JSON), or the server failed partway. A refusal (4xx) or a failed upload cannot have.
 */
const mayHaveCreatedJob = (error: unknown): boolean =>
  error instanceof ApiError
    ? (error.status < 400 || error.status >= 500) &&
      error.code !== 'upload_failed'
    : true;

const markdown = (segments: Segment[], text: string): string => {
  const diarized = segments.some((segment) => segment.speaker !== undefined);
  if (!diarized) return `${text.trim()}\n`;

  const lines: string[] = [];
  let current: string | undefined;

  for (const segment of segments) {
    if (segment.speaker !== current) {
      if (current !== undefined) lines.push('');
      lines.push(`**${segment.speaker}**`);
      current = segment.speaker;
    }
    lines.push(segment.text.trim());
  }

  return `${lines.join('\n')}\n`;
};

/**
 * `ot transcribe <file>` — the whole product in one command.
 *
 * Artifacts ALWAYS land on disk. What comes back to the caller is the transcript
 * only when it is small; otherwise a receipt with paths and a section index. An
 * agent that receives a 20,000-word transcript has spent its context on the
 * least useful representation of the work.
 */
export const transcribe = async (
  options: TranscribeOptions
): Promise<number> => {
  const log = options.log ?? ((line: string) => console.log(line));
  const progress = options.progress ?? ((line: string) => console.error(line));
  const dir = options.configDir ?? defaultConfigDir();

  const store = await loadCredentials(dir);
  const credential = resolveCredential(store, { orgId: options.orgId });

  const client =
    options.client ??
    new OpenTranscription({
      apiKey: credential.apiKey,
      baseUrl: apiBaseUrl(),
    });

  const bytes = await readAudio(options.file);
  const fileName = basename(options.file);
  if (options.outDir) await makeOutDir(options.outDir);

  progress(`Uploading ${fileName}...`);
  const job = await client
    .transcribe({
      file: bytes,
      fileName,
      ...(options.model ? { model: options.model } : {}),
      ...(options.language ? { language: options.language } : {}),
      ...(options.diarize === undefined
        ? {}
        : { diarization: options.diarize }),
      // One-way: the flag only ever turns word timing OFF. Sending `true` when it
      // is absent would narrow the router to models that promise word timestamps,
      // which is not what saying nothing means.
      ...(options.noWordTimestamps ? { wordTimestamps: false } : {}),
      ...(options.vocab ? { customWords: parseVocab(options.vocab) } : {}),
      ...(options.vocabList ? { vocabularyListId: options.vocabList } : {}),
    })
    .catch((error: unknown) => {
      if (mayHaveCreatedJob(error)) {
        progress(
          'The job may have started anyway. Run `ot jobs` to check before you transcribe the file again.'
        );
      }
      throw error;
    });

  // Printed before the wait: if the connection drops or the user stops the
  // command, the job keeps running and this id is how they get the result.
  progress(`Transcribing... (job ${job.id})`);
  const finished = await client.waitForJob(job.id).catch((error: unknown) => {
    // Only the wait broke. Running the command again would pay for the same
    // audio twice, so say where the result will be instead.
    if (!(error instanceof JobFailedError)) {
      progress(
        `Lost contact, but the job is still running. Do not transcribe the file again: read it with \`ot show ${job.id}\`.`
      );
    }
    throw error;
  });
  if (finished.status === 'cancelled') {
    throw new Error(`The transcription was cancelled (job ${job.id}).`);
  }

  const transcript = (finished.transcript ?? {}) as TranscriptPayload;
  const segments = transcript.segments ?? [];
  const text = transcript.text ?? segments.map((s) => s.text).join(' ');

  const stem = basename(fileName, extname(fileName));
  const target = options.outDir ?? dirname(options.file);
  const artifacts: Record<string, string> = {
    transcript: join(target, `${stem}.transcript.md`),
    json: join(target, `${stem}.json`),
  };
  if (segments.length > 0) {
    artifacts.srt = join(target, `${stem}.srt`);
    artifacts.vtt = join(target, `${stem}.vtt`);
  }

  await writeFile(artifacts.transcript!, markdown(segments, text), 'utf8');
  await writeFile(
    artifacts.json!,
    `${JSON.stringify(finished, null, 2)}\n`,
    'utf8'
  );
  if (artifacts.srt)
    await writeFile(artifacts.srt, formatSrt(segments), 'utf8');
  if (artifacts.vtt)
    await writeFile(artifacts.vtt, formatVtt(segments), 'utf8');

  const durationSeconds =
    typeof finished.duration_seconds === 'number'
      ? finished.duration_seconds
      : (segments.at(-1)?.end ?? 0);

  const summary = summarize({
    segments,
    text,
    artifacts,
    durationSeconds,
    jobId: job.id,
    model: String(finished.model_id ?? options.model ?? 'auto'),
  });

  // Before the transcript or receipt, never after: an inline transcript is
  // read top-down and a flagged one must not be taken at face value.
  const warning = finished.metadata?.quality_warning;
  if (warning) log(describeWarning(warning));

  log(summary.body);

  return 0;
};
