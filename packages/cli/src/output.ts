/**
 * What the CLI hands back to the agent.
 *
 * A transcript is the worst possible thing to return to a model: it is long,
 * mostly uninteresting, and it displaces the context the agent needs to actually
 * do the work. So the full artifacts always go to disk, and what comes back is
 * either the transcript (when it is small enough to be free) or a receipt that
 * says where things are and how to reach into them.
 *
 * The section index is DETERMINISTIC on purpose — speaker turns and silence
 * gaps, labelled with first sentences. No model call: a summarizer here would
 * make every transcription slow, non-reproducible, and billed twice.
 */

import { type QualityWarning } from '@opentranscription/sdk';

export type Segment = {
  start: number;
  end: number;
  text: string;
  speaker?: string;
};

/**
 * One line the agent can act on: which check fired, why, and whether the job
 * cost anything — the platform refunds `empty` and `sparse` results. Shared by
 * `ot transcribe` and `ot show` so the verdict reads the same from either.
 */
export const describeWarning = (warning: QualityWarning): string => {
  const detail = [
    warning.reasonCode,
    warning.detectedLanguage
      ? `detected ${warning.detectedLanguage}`
      : undefined,
    warning.wordsPerMinute === null || warning.wordsPerMinute === undefined
      ? undefined
      : `${warning.wordsPerMinute} words/min`,
  ]
    .filter(Boolean)
    .join(', ');
  const charge = warning.billable ? 'charged normally' : 'not charged';

  return `Warning: the quality gate flagged this result as ${warning.tier} (${detail}); ${charge}.`;
};

export type Section = { start: number; label: string };

/** A pause at least this long reads as a topic change. */
const SILENCE_GAP_SECONDS = 8;

/**
 * A section has to be worth jumping to. Without this, a rapid exchange produces
 * one entry every couple of seconds — a second transcript rather than a way to
 * navigate the first. Found on a real 6-minute recording that yielded 50-odd
 * sections labelled "Where?" and "To—".
 */
const MIN_SECTION_SECONDS = 30;

const MAX_LABEL_CHARS = 80;

/** Rough token estimate; ~4 chars per token is close enough to pick a branch. */
const INLINE_TOKEN_BUDGET = 2_000;

const firstSentence = (text: string): string => {
  const trimmed = text.trim();
  const match = trimmed.match(/^.*?[.!?](?=\s|$)/);
  const candidate = match ? match[0] : trimmed;

  return candidate.length > MAX_LABEL_CHARS
    ? `${candidate.slice(0, MAX_LABEL_CHARS - 1).trimEnd()}…`
    : candidate;
};

export const buildSections = (segments: Segment[]): Section[] => {
  const sections: Section[] = [];
  let previous: Segment | undefined;

  let sectionStart = Number.NEGATIVE_INFINITY;

  for (const segment of segments) {
    const speakerChanged =
      previous !== undefined && segment.speaker !== previous.speaker;
    const longPause =
      previous !== undefined &&
      segment.start - previous.end >= SILENCE_GAP_SECONDS;
    const matured = segment.start - sectionStart >= MIN_SECTION_SECONDS;

    if (previous === undefined || ((speakerChanged || longPause) && matured)) {
      sections.push({
        start: segment.start,
        label: firstSentence(segment.text),
      });
      sectionStart = segment.start;
    }

    previous = segment;
  }

  return sections;
};

const pad = (value: number, width = 2): string =>
  String(Math.floor(value)).padStart(width, '0');

const timestamp = (seconds: number, msSeparator: ',' | '.'): string => {
  // Round once, before splitting. Rounding only the fraction turned 1.9996 into
  // `00:00:01,1000`, which is not a valid subtitle timestamp.
  const total = Math.round(seconds * 1000);
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const secs = Math.floor((total % 60_000) / 1000);

  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}${msSeparator}${pad(total % 1000, 3)}`;
};

// Cues are separated by a BLANK line, and the file ends with a single newline.
// Players are forgiving about a missing trailing newline and unforgiving about a
// missing separator, which silently merges two cues into one.
export const formatSrt = (segments: Segment[]): string =>
  `${segments
    .map((segment, index) =>
      [
        String(index + 1),
        `${timestamp(segment.start, ',')} --> ${timestamp(segment.end, ',')}`,
        segment.text.trim(),
      ].join('\n')
    )
    .join('\n\n')}\n`;

export const formatVtt = (segments: Segment[]): string =>
  `WEBVTT\n\n${segments
    .map((segment) =>
      [
        `${timestamp(segment.start, '.')} --> ${timestamp(segment.end, '.')}`,
        segment.text.trim(),
      ].join('\n')
    )
    .join('\n\n')}\n`;

const humanDuration = (seconds: number): string => {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours > 0 ? `${hours}h${pad(minutes)}m` : `${minutes}m`;
};

export type SummarizeInput = {
  segments: Segment[];
  text: string;
  artifacts: Record<string, string>;
  durationSeconds: number;
  model: string;
  /** Printed on the receipt, because `ot show` needs it. */
  jobId?: string;
};

export type Summary = { inline: boolean; body: string };

export const summarize = (input: SummarizeInput): Summary => {
  const estimatedTokens = Math.ceil(input.text.length / 4);

  if (estimatedTokens <= INLINE_TOKEN_BUDGET) {
    return { inline: true, body: input.text.trim() };
  }

  const words = input.text.trim().split(/\s+/).length;
  const speakers = new Set(
    input.segments
      .map((segment) => segment.speaker)
      .filter((speaker): speaker is string => speaker !== undefined)
  );

  const lines = [
    `✓ transcribed  (${words.toLocaleString('en-US')} words · ${humanDuration(
      input.durationSeconds
    )} · ${input.model})`,
    '',
  ];

  // Omitted entirely when the model did not diarize. "speakers: 0" would read as
  // a finding about the audio rather than a fact about the request.
  if (speakers.size > 0) {
    lines.push(`${speakers.size} speakers`, '');
  }

  if (input.jobId) lines.push(`${'job'.padEnd(10)} ${input.jobId}`);
  for (const [name, path] of Object.entries(input.artifacts)) {
    lines.push(`${name.padEnd(10)} ${path}`);
  }

  const sections = buildSections(input.segments);
  if (sections.length > 1) {
    lines.push('', 'Sections:');
    for (const section of sections) {
      lines.push(
        `  ${timestamp(section.start, '.').slice(0, 8)}  ${section.label}`
      );
    }
  }

  return { inline: false, body: lines.join('\n') };
};
