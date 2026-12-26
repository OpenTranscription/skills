import {
  ApiError,
  JobFailedError,
  type PaymentDetails,
} from '@opentranscription/sdk';

/** 1 credit = $0.01. */
const dollars = (credits: number): string =>
  `${credits < 0 ? '-' : ''}$${(Math.abs(credits) / 100).toFixed(2)}`;

const paymentLines = (payment: PaymentDetails): string[] => {
  const lines = [
    `Balance: ${dollars(payment.balance_credits)}. This request needs ${dollars(payment.required_credits)}.`,
  ];
  if (payment.reset_at) {
    lines.push(`Free minutes reset on ${payment.reset_at.slice(0, 10)}.`);
  }
  lines.push(`Add credits (sign in on the web): ${payment.checkout_url}`);
  return lines;
};

/**
 * `fetch` rejects with a bare "fetch failed" and hides the reason in `cause`.
 * Returns the reason's code (`ENOTFOUND`, `ECONNREFUSED`), or `undefined` when
 * the error is something else.
 */
const networkFailure = (error: Error): string | undefined => {
  // `terminated` is the same failure once the reply had started.
  if (
    !(error instanceof TypeError) ||
    !['fetch failed', 'terminated'].includes(error.message)
  ) {
    return undefined;
  }
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : 'network error';
};

/**
 * What the bin entry prints for a failure. A refused payment also says what
 * the request would cost and where to add credits: an agent can hand the user
 * a link, but only the user can top up, and "Insufficient credits" alone
 * leaves them hunting for the billing page.
 */
export const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return 'Something went wrong.';
  if (error instanceof ApiError && error.payment) {
    return [error.message, ...paymentLines(error.payment)].join('\n');
  }
  if (error instanceof ApiError && error.code === 'upload_failed') {
    return `The audio upload failed (HTTP ${error.status}). Nothing was charged. Run the command again.`;
  }
  if (error instanceof ApiError && error.status === 401) {
    if (process.env.OT_API_KEY?.trim()) {
      return `${error.message}. The key came from OT_API_KEY: replace it, or unset it to use your saved sign-in. If you passed --org, the saved sign-in was used instead: run \`ot login --org <id>\` to renew it.`;
    }
    return `${error.message}. Run \`ot login\` to sign in again. If you use several workspaces, name the one to renew: \`ot login --org <id>\`.`;
  }
  if (
    error instanceof ApiError &&
    error.message === 'Unsupported file format'
  ) {
    return 'Unsupported file format. Use mp3, m4a, mp4, wav, flac, ogg, oga, opus or webm.';
  }
  if (error instanceof JobFailedError && error.code) {
    return `${error.message} (${error.code})`;
  }
  const network = networkFailure(error);
  if (network) {
    return `Could not reach OpenTranscription (${network}). Check your internet connection.`;
  }
  return error.message;
};
