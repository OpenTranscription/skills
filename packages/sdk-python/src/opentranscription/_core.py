"""Everything the sync and async clients share that does not touch the network.

Both clients are thin I/O wrappers over this module. Keeping the decisions here
means there is one place where a rule lives, rather than two that agree until
someone edits one of them.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from typing import IO, Any, Union

import httpx

from ._errors import ApiError

# The API is served from the apex, not an `api.` subdomain: this is the
# `servers` entry in the published OpenAPI document.
DEFAULT_BASE_URL = "https://opentranscription.io"

#: Seconds between polls in `wait_for_job`.
DEFAULT_POLL_INTERVAL = 2.0

#: How many times a 429 is waited out before the caller hears about it.
RATE_LIMIT_RETRIES = 4

#: Seconds between create attempts after an audio inspection failure.
AUDIO_INSPECTION_RETRY_DELAYS = (0.5, 1.0)

#: Seconds between reconnects in `wait_for_job`: about a minute before giving up.
POLL_RETRY_DELAYS = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)

#: Longest we will honour an `X-RateLimit-Reset` for, in seconds.
MAX_RATE_LIMIT_WAIT = 60.0

#: Statuses the API will never move away from.
TERMINAL = frozenset({"completed", "failed", "cancelled"})

#: Statuses a job can still leave. Together with TERMINAL these must cover the
#: API's whole `JobStatus` union, which `tests/test_spec_parity.py` checks
#: against the generated types: a status in neither set reads as still-running,
#: so `wait_for_job` would poll a finished job until the caller gave up.
#:
#: `queued` is deliberately absent. That is AssemblyAI's provider-side status,
#: not ours. A new job here starts at `uploaded`.
IN_FLIGHT = frozenset({"pending_upload", "uploaded", "processing"})

MIME_BY_EXTENSION = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "wav": "audio/wav",
    "flac": "audio/flac",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "opus": "audio/opus",
    "webm": "audio/webm",
}

#: Request fields `transcribe` deliberately does not offer.
#:
#: `file_path` is the server's name for the uploaded object; `transcribe`
#: supplies it from the upload response and a caller may not invent one.
#: `duration` is client-declared and can only ever RAISE the credit hold, and a
#: caller here holds a file rather than a decoded duration, so offering it
#: invites a wrong guess for no gain. `router` is a nested
#: strategy-and-constraints object; `model="auto/best"` covers the common case
#: and the full router is its own design.
#:
#: `tests/test_spec_parity.py` fails if one of these leaves the API, so this
#: cannot decay into a graveyard of names nobody recognises.
DECLINED_FIELDS = frozenset({"file_path", "duration", "router"})

FileInput = Union[str, "os.PathLike[str]", bytes, bytearray, IO[bytes]]

Job = dict[str, Any]
CatalogModel = dict[str, Any]


class NotGiven:
    """The absence of an argument, for parameters where `None` is a real value.

    `audio_retention_days=None` means "retain indefinitely",
    `diarization=False` means "force diarization off", and
    `word_timestamps=False` means "do not store or return word timing". None of
    them can double as "the caller said nothing", so the default has to be a
    third thing, and NOT_GIVEN is the only one that leaves the server default
    alone.
    """

    _instance: NotGiven | None = None

    def __new__(cls) -> NotGiven:
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __bool__(self) -> bool:
        return False

    def __repr__(self) -> str:
        return "NOT_GIVEN"


NOT_GIVEN = NotGiven()


def poll_retry_delay(error: Exception, failures: int) -> float | None:
    """How long to wait after a failed poll, or `None` to raise it.

    A dropped connection or a 5xx says nothing about the job. A 4xx is an answer
    and will not change.
    """
    transient = (
        error.status >= 500
        if isinstance(error, ApiError)
        else isinstance(
            error,
            (httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError),
        )
    )
    if not transient or failures >= len(POLL_RETRY_DELAYS):
        return None
    return POLL_RETRY_DELAYS[failures]


def content_type_for(file_name: str) -> str:
    """The audio MIME type implied by a file name."""
    _, _, extension = file_name.rpartition(".")
    return MIME_BY_EXTENSION.get(extension.lower(), "application/octet-stream")


def resolve_file(file: FileInput, file_name: str | None) -> tuple[bytes, str]:
    """Read the audio, and settle on the name it is uploaded under.

    Accepts a path, an open binary file, or raw bytes. Raw bytes carry no name,
    and the name decides both the declared filename and the Content-Type, so
    inventing one would silently upload `application/octet-stream`.
    """
    if isinstance(file, (bytes, bytearray)):
        if not file_name:
            raise ValueError("file_name is required when passing raw bytes")
        return bytes(file), file_name

    if hasattr(file, "read"):
        handle: IO[bytes] = file  # type: ignore[assignment]
        data = handle.read()
        if file_name:
            return data, file_name
        name = getattr(handle, "name", None)
        if not isinstance(name, str):
            raise ValueError("file_name is required for a stream with no name")
        return data, os.path.basename(name)

    path = os.fspath(file)
    with open(path, "rb") as opened:
        return opened.read(), file_name or os.path.basename(path)


def build_request(file_path: str, options: Mapping[str, Any]) -> dict[str, Any]:
    """The `POST /transcriptions` body: the server's file_path plus what was given.

    Only `NOT_GIVEN` counts as absent. `False` and `None` are values the API
    reads, and dropping either applies the opposite policy to the one asked for.

    `file_path` is written last so a caller who somehow passes one cannot
    redirect the job at another organisation's object.
    """
    request = {
        key: value for key, value in options.items() if not isinstance(value, NotGiven)
    }
    request["file_path"] = file_path
    return request


def retry_after_seconds(
    headers: Mapping[str, str], now: float, fallback: float
) -> float:
    """How long the server wants us to wait.

    `Retry-After` is seconds; `X-RateLimit-Reset` is an epoch second. Neither
    usable means waiting the poll interval rather than hammering immediately.

    Today the API sends only the second: the rate limiter sets
    `X-RateLimit-{Limit,Remaining,Reset}` and no `Retry-After`. The first branch
    is kept because it is the standard header and costs nothing, but it is not
    the one that fires.
    """
    try:
        retry_after = float(headers["retry-after"])
        if retry_after > 0:
            return retry_after
    except (KeyError, TypeError, ValueError):
        pass

    try:
        delta = float(headers["x-ratelimit-reset"]) - now
        if delta > 0:
            return min(delta, MAX_RATE_LIMIT_WAIT)
    except (KeyError, TypeError, ValueError):
        pass

    return fallback


def is_terminal(status: str) -> bool:
    return status in TERMINAL


def error_body(response: httpx.Response) -> dict[str, Any]:
    """Read the error fields if the response body is a JSON object."""
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def api_error(response: httpx.Response, body: dict[str, Any]) -> ApiError:
    """Turn a non-2xx response into an `ApiError`."""
    message = body.get("error")
    code = body.get("code")
    return ApiError(
        message if isinstance(message, str) else response.reason_phrase,
        response.status_code,
        code if isinstance(code, str) else None,
        _payment_details(body) if response.status_code == 402 else None,
    )


def _payment_details(body: dict[str, Any]) -> dict[str, Any] | None:
    """The payment fields of a 402 body, or `None` when it lacks them.

    An older API sent only `error` and `code`, so a missing field means there
    is nothing to report rather than a malformed response.
    """
    balance = body.get("balance_credits")
    required = body.get("required_credits")
    checkout_url = body.get("checkout_url")
    if not (
        isinstance(balance, (int, float))
        and isinstance(required, (int, float))
        and isinstance(checkout_url, str)
    ):
        return None

    details: dict[str, Any] = {
        "balance_credits": balance,
        "required_credits": required,
        "checkout_url": checkout_url,
    }
    reset_at = body.get("reset_at")
    if isinstance(reset_at, str):
        details["reset_at"] = reset_at
    return details


def success_body(response: httpx.Response) -> dict[str, Any]:
    """The decoded body of a 2xx response, or an `ApiError` saying why there is none.

    A 200 is not proof of JSON. Point `base_url` at a locale-prefixed page
    (`https://opentranscription.io/en`) and the website answers every route
    with its HTML, status 200, which `response.json()` would surface as a bare
    `JSONDecodeError` naming a character offset and nothing else. Raising
    `ApiError` instead keeps the promise that every failed call is one
    `except OpenTranscriptionError` away, and the message names what came back
    and from where, since the fix is almost always the URL.

    Anything that is JSON but not an object reads as `{}`: the clients only
    ever `.get` on the result, and that is the behaviour they always had.
    """
    try:
        body = response.json()
    except ValueError:
        content_type = response.headers.get("content-type") or "no content-type"
        raise ApiError(
            f"Expected a JSON response but got {content_type} "
            f"(HTTP {response.status_code}) from {response.url}; check base_url",
            response.status_code,
        ) from None
    return body if isinstance(body, dict) else {}


def normalize_base_url(base_url: str | None) -> str:
    return (base_url or DEFAULT_BASE_URL).rstrip("/")


def job_or_raise(job: Job) -> Job | None:
    """`None` while the job is still running; the job once it is done.

    Raises `JobFailedError` on a failed job, so both poll loops treat failure
    the same way without either of them deciding what failure means.
    """
    from ._errors import JobFailedError

    if not is_terminal(str(job.get("status", ""))):
        return None
    if job.get("status") == "failed":
        raise JobFailedError(job)
    return job
