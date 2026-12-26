/**
 * The error shapes of the failed threads on a live install (Dec 26: 14 readable of the 17 reported), as
 * `failureText` hands them to the core, with the turn.failed fields that go with each.
 * Shapes only: no message text, titles or ids.
 */
export interface FailedShape {
  /** How many of the failed threads had it. */
  seen: number;
  provider: string;
  category: string | null;
  httpStatus: number | null;
  text: string;
}

export const SHAPES = {
  accountTimeout: { seen: 6, provider: 'acp-antigravity', category: null, httpStatus: null, text: 'Provisioning thread failed: Timed out preparing the selected Antigravity account. Try again or switch accounts.' },
  freeRateLimit: { seen: 2, provider: 'pi', category: 'rate-limit', httpStatus: 429, text: '429: {"message":"Rate limit exceeded: free-models-per-day-high-balance. ","code":429}' },
  startTimeout: { seen: 3, provider: 'acp-hermes-lead', category: null, httpStatus: null, text: "Command turn.submit failed: The agent didn't start in time. Your message was not sent; send it again to retry." },
  promptTooBig: { seen: 2, provider: 'acp-hermes-lead', category: null, httpStatus: null, text: 'Internal error: admitted_turn_failed' },
  emptyInternal: { seen: 1, provider: 'acp-hermes-lead', category: null, httpStatus: null, text: 'Command thread.start failed: Internal error: {"details":""}' },
  codexSignedOut: { seen: 3, provider: 'codex', category: 'unauthorized', httpStatus: null, text: 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.' },
  internalTimeout: { seen: 0, provider: 'acp-hermes-lead', category: null, httpStatus: null, text: 'Command thread.start failed: Internal error: timed out' },
} satisfies Record<string, FailedShape>;

/** GitHub Copilot's own words, as it sends them: a normal agent reply in a turn that completes, not an error event. */
export const COPILOT_EMPTY = 'Error: You have exceeded your monthly quota (Request ID: 00000000-0000-0000-0000-000000000000)';
