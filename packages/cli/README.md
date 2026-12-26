<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/OpenTranscription/skills/main/assets/banner-dark.png">
  <img alt="OpenTranscription. Every speech-to-text model worth using. One command." src="https://raw.githubusercontent.com/OpenTranscription/skills/main/assets/banner-light.png">
</picture>

# @opentranscription/cli

[![npm](https://img.shields.io/npm/v/@opentranscription/cli)](https://www.npmjs.com/package/@opentranscription/cli)
[![node](https://img.shields.io/node/v/@opentranscription/cli)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/@opentranscription/cli)](../../LICENSE)

Transcribe audio from your terminal. Built for coding agents that have a shell,
and perfectly usable by hand.

```bash
npm install -g @opentranscription/cli
ot login
ot transcribe meeting.mp3
```

An hour-long meeting comes back like this:

```
$ ot transcribe meeting.mp3

✓ transcribed  (8,000 words · 59m · deepgram/nova-3)

3 speakers

job        3f1c9a52-7d1e-4c8b-9a06-5b2e8d74c1f0
transcript meeting.transcript.md
json       meeting.json
srt        meeting.srt
vtt        meeting.vtt

Sections:
  00:00:00  So the migration is the thing I keep coming back to.
  00:01:01  Let me pull the numbers before we decide anything.
  00:15:40  I can have the dashboard ready by Thursday.
```

Everything is on disk. The agent spent a filename, not the ~10,400 tokens that
transcript would have cost it, and it knows where to look. Short recordings
print inline instead, because a receipt for eight seconds of audio is worse
than the audio. Either way, a result the platform's quality gate flagged opens
with a `Warning:` line that says why and whether it was charged.

Progress goes to stderr and names the job id before the wait starts. A brief
drop in the connection is waited out for about a minute. After that, or if you
stop the command, the job keeps running: read it later with `ot show <job-id>`.

## Commands

```
ot login [--org <id>]        sign in (opens your browser)
ot logout [--org <id>] [--all] forget one workspace, or all of them
ot whoami                    show signed-in workspaces
ot switch <org-id>           choose which workspace commands use
ot transcribe <file>         transcribe an audio file
ot jobs [--limit 10]         recent transcriptions
ot show <job-id>             read a transcript, or part of one
ot models [--language es]    the model catalogue
```

## Reading part of a transcript

```bash
ot show <job-id> --from 12:30 --to 18:00
```

The slicing happens in the CLI: `ot show` fetches the job and prints only the
range you asked for. The bytes land in this process instead of in your agent's
context, and re-reading a section never re-transcribes anything. Some models
return no timestamps; a range cannot be applied to those, and `ot show` says so.

When the platform's quality gate flagged a result as empty, sparse, or in a
language the model does not support, `ot show` prints the same `Warning:` line
`ot transcribe` did, so a job read back later carries its verdict with it.

## Choosing a model

```bash
ot models --language es
ot transcribe interview.wav --model auto/cheapest --diarize
```

`auto/best`, `auto/cheapest` and `auto/fastest` route for you. `ot models` lists
everything else with per-minute pricing and measured accuracy. A model marked
`deprecated → <successor>` sits at the bottom of the list: it still works when
named, but the `auto/*` strategies no longer pick it, so move to the successor.

## Signing in

`ot login` uses the OAuth device flow: it prints a code, opens your browser, and
you approve the terminal from a page you are already signed in to. The key goes
straight to disk without passing through your clipboard. Credentials are stored
per workspace in `~/.config/opentranscription/`, mode `0600`.

## Environment

- `OT_API_KEY` is used instead of the saved sign-in, for CI and other places without a browser. `--org` still picks a saved sign-in. The key decides which workspace is billed.
- `OT_API_URL` points at a different API host. Defaults to `https://opentranscription.io`.
- `OT_CONFIG_DIR` sets where credentials live. Defaults to `$XDG_CONFIG_HOME/opentranscription`, or `~/.config/opentranscription`.

Requires Node 22 or newer. Published with
[provenance](https://docs.npmjs.com/generating-provenance-statements), so every
release links to the commit and workflow run that built it.

## License

MIT
