# Troubleshooting `ot`

Read this when a command failed and the one-line message was not enough.

## Login

**`ot login` prints a code and then nothing happens.**
The flow waits for a human to approve in a browser. Nothing will change until
someone opens the URL, signs in, picks a workspace and clicks approve. If no
browser opened, the URL in the output is the whole thing, and it can be opened
on any device.

**"The code expired before it was approved."**
The code is good for 15 minutes. Run `ot login` again for a fresh one.

**"Authorization was declined in the browser."**
Someone clicked cancel. Nothing was issued.

**Approval succeeded but the workspace is wrong.**
Each key belongs to exactly one workspace, fixed when it is issued. Run
`ot login --org <id>` to add a key for a second workspace; that does not sign
you out of the first. `ot whoami` lists what is stored, `ot switch <id>` changes
which one commands use by default.

## Workspaces

**"No credential stored for organization X."**
There is no key for that workspace, so the command stopped instead of reaching
for a different one. This is deliberate: an API key is bound to its workspace at
issue time, so falling back would silently run the command against the wrong
account with a perfectly valid credential. Fix it with `ot login --org X`.

## Transcription

**`No such file: <path>` or `<path> is a folder. Pass an audio file.`**
The CLI checks the path before uploading anything, so nothing was billed.
Relative paths resolve from the current directory, and the command takes one
audio file, not a folder of them.

**`Option '--out <value>' argument missing` / `Unknown option '--langauge'`.**
Every flag that takes a value needs one, and unknown flags are an error rather
than ignored, so a typo cannot silently drop `--language` or `--out`. The
command stops before doing anything; exit code 2.

**"Free minutes exhausted" / "Insufficient credits" / "Outstanding balance."**
Billing is per second of audio. Free minutes reset monthly; credits do not
expire on a schedule. The error prints the balance, what the request would
cost, the reset date when free minutes ran out, and an `Add credits` link.
Give the user that link: it opens the billing page, which needs them signed in
on the web, and the CLI cannot top up.

**"Could not reach OpenTranscription."**
The network request failed. While waiting for a job, the CLI first keeps trying
for about a minute. If `Transcribing... (job <id>)` was printed first,
the upload worked and the job is still running. Do not transcribe the file
again: run `ot show <id>` once the connection is back. If only `Uploading` was
printed, run `ot jobs` first to check whether a job was created.

**"API key has been revoked", "expired" or "Invalid API key."**
The saved sign-in no longer works. Run `ot login` again, or
`ot login --org <id>` to renew one of several workspaces. If the message names
`OT_API_KEY` and you did not pass `--org`, the refused key came from that
variable instead: replace it, or unset it to use the saved sign-in.

**The job failed.**
The output includes a machine-readable code. `unsupported_audio` often means
the container says one thing and the bytes say another; re-encoding fixes most
of them:

```
ffmpeg -i broken.m4a -ac 1 -ar 16000 -c:a libmp3lame fixed.mp3
```

**The file is a video.**
The API accepts audio only. Extract the track first:

```
ffmpeg -i talk.mp4 -vn -ac 1 -ar 16000 -c:a libmp3lame talk.mp3
```

**The file is over 100 MiB.**
That is the upload cap. Re-encoding to 16 kHz mono MP3 shrinks most recordings
by an order of magnitude without hurting accuracy, since speech models
downsample to 16 kHz anyway.

**Speaker labels are missing.**
Diarization is off by default and not every model supports it. Pass `--diarize`,
and check `ot models` for a model that lists diarization.

**The transcript is in the wrong language.**
Detection works from the first stretch of audio, so a long English intro on a
Spanish recording can throw it. Pass `--language es` to skip detection.

## Environment

**`ot: command not found` after installing.**
The npm global bin directory is not on `PATH`. `npm prefix -g` prints the install
prefix; the binaries sit in its `bin` subdirectory on macOS and Linux, and
directly inside it on Windows. (`npm bin -g` was removed in npm 9, so it errors
on the npm that ships with Node 22.) As a fallback, `npx @opentranscription/cli`
works without a global install, at the cost of a slower start.

**Nothing works and there is no network.**
The CLI talks to `https://opentranscription.io`. In a sandbox without outbound
network, which includes some hosted agent environments, no amount of retrying
will help. This is a tool for a terminal or an IDE.

**"OT_API_KEY is set, so commands use that key unless you pass --org."**
The variable takes priority over the saved sign-in, and its workspace is the one
billed. Pass `--org <id>` to use a saved sign-in for one command, or unset the
variable.

**Pointing at a different API.**
`OT_API_URL` overrides the endpoint and `OT_CONFIG_DIR` overrides where
credentials are stored. Both are for testing against staging; neither is needed
in normal use.
