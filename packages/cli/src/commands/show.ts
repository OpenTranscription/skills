import { OpenTranscription } from '@opentranscription/sdk';

import {
  defaultConfigDir,
  loadCredentials,
  resolveApiKey,
} from '../credentials.js';
import { apiBaseUrl } from '../env.js';
import { describeWarning, type Segment } from '../output.js';

export type ShowOptions = {
  jobId: string;
  from?: string | undefined;
  to?: string | undefined;
  orgId?: string | undefined;
  configDir?: string;
  log?: (line: string) => void;
  client?: Pick<OpenTranscription, 'getJob'>;
};

/**
 * Accepts `90`, `1:30`, or `1:02:03`. An agent reading a section index sees
 * `00:12:30` and should be able to paste it straight back.
 */
export const parseTimecode = (value: string): number => {
  const parts = value.split(':').map(Number);

  if (parts.some((part) => Number.isNaN(part))) {
    throw new Error(`Not a timecode: ${value}`);
  }

  return parts.reduce((total, part) => total * 60 + part, 0);
};

/**
 * `ot show <job> [--from] [--to]` — read part of a transcript.
 *
 * The slicing happens HERE, not on the server: there is no range endpoint, and
 * inventing one in the client would be a lie about the API. The bytes still land
 * in this process rather than in the agent's context, which is the point.
 */
export const show = async (options: ShowOptions): Promise<number> => {
  const log = options.log ?? ((line: string) => console.log(line));

  const client =
    options.client ??
    (await (async () => {
      const store = await loadCredentials(
        options.configDir ?? defaultConfigDir()
      );
      return new OpenTranscription({
        apiKey: resolveApiKey(store, { orgId: options.orgId }),
        baseUrl: apiBaseUrl(),
      });
    })());

  // Read before the request, so a bad timecode fails whatever the job holds.
  const from = options.from ? parseTimecode(options.from) : 0;
  const to = options.to ? parseTimecode(options.to) : Number.POSITIVE_INFINITY;

  const job = await client.getJob(options.jobId);
  const transcript = (job.transcript ?? {}) as {
    text?: string;
    segments?: Segment[];
  };
  const segments = transcript.segments ?? [];

  // Goes first, before any transcript text: an agent that reads only the top of
  // the output must not take a flagged result at face value.
  const warning = job.metadata?.quality_warning;
  if (warning) log(describeWarning(warning));

  if (segments.length === 0) {
    if (transcript.text && (options.from || options.to)) {
      // Printing all of it would hand the caller the bulk they asked to avoid,
      // under a range it does not match.
      log(
        `This transcript has no timestamps, so --from and --to cannot be used. Run \`ot show ${options.jobId}\` to read all of it.`
      );
      return 1;
    }
    if (transcript.text) {
      log(transcript.text.trim());
      return 0;
    }
    log(`Job ${options.jobId} has no transcript (status: ${job.status}).`);
    if (job.error) {
      log(job.error_code ? `${job.error} (${job.error_code})` : job.error);
    }
    return 1;
  }

  // Overlap, not containment: a segment straddling the boundary is what the
  // caller asked to read, and dropping it silently loses the sentence they
  // pointed at.
  const slice = segments.filter(
    (segment) => segment.end > from && segment.start < to
  );

  if (slice.length === 0) {
    log('Nothing in that range.');
    return 1;
  }

  let speaker: string | undefined;
  for (const segment of slice) {
    if (segment.speaker !== undefined && segment.speaker !== speaker) {
      log(`\n**${segment.speaker}**`);
      speaker = segment.speaker;
    }
    log(segment.text.trim());
  }

  return 0;
};
