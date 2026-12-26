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
  internalTimeout: { seen: 0, provider: 'acp-hermes-lead', category: null, httpStatus: null, text: 'Command thread.start failed: Internal error: timed out' },
} satisfies Record<string, FailedShape>;

/** GitHub Copilot's own words (the Director's report): the account is empty whatever a meter says. */
export const COPILOT_EMPTY = 'You have exceeded your monthly quota';
