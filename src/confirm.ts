import { acceptedContent, inputRequired, inputResponse, type InputRequiredResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ToolRefusal } from './errors.js';
import type { RefSigner } from './refs.js';

/** What a tool sees of the request for a confirmation: the client's capabilities and a retry's answers. */
export interface ConfirmContext {
  mcpReq: {
    envelope?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState: () => unknown;
  };
}

const CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const KEY = 'confirm';
const answer = z.object({ confirm: z.literal(true) });

const canAsk = (ctx: ConfirmContext) =>
  Boolean((ctx.mcpReq.envelope?.[CAPABILITIES] as { elicitation?: unknown } | undefined)?.elicitation);

/** What the server records about one confirmation round: codes and presence flags only, never ids or secrets. */
type Seen = { tool: string; requestState: boolean; inputResponses: boolean };

/** One stderr line per refusal or first call. Callers pass nothing but code-shaped words. */
export function logConfirm(seen: Seen, what: string): void {
  console.error(
    `shukal-mcp confirm tool=${seen.tool} ${what} requestState=${seen.requestState ? 1 : 0} ` +
      `inputResponses=${seen.inputResponses ? 1 : 0}`,
  );
}

/** How long a confirmation question stays answerable. */
export const CONFIRMATION_TTL_MS = 5 * 60_000;

export const stale = () =>
  new ToolRefusal(
    'CONFIRMATION_STALE',
    'The list changed after the person confirmed. Nothing was changed. Call ' +
      'the tool again so the user is asked about the list as it is now.',
  );

/**
 * Asks the person, not the model: a multi-round-trip elicitation the client shows to the user (2026-07-28 MRTR).
 * Returns null once the person accepted this exact action, else the input-required result to return. The signed
 * requestState binds the action (list, list revision, items) and an expiry. The revision moves when the action is
 * done, so an accepted answer cannot be replayed; a state for another action, or an expired one, is refused.
 * A client without elicitation is refused: the person does it in the Shukal app.
 */
export function personConfirms(
  ctx: ConfirmContext,
  refs: RefSigner,
  ask: { tool: string; action: string; message: string },
): InputRequiredResult | null {
  const { action, message } = ask;
  const given = ctx.mcpReq.requestState();
  const responses = ctx.mcpReq.inputResponses;
  const seen = { tool: ask.tool, requestState: typeof given === 'string', inputResponses: responses !== undefined };
  const refuse = (reason: string) => {
    logConfirm(seen, `reason=${reason}`);
    return reason;
  };
  if (typeof given !== 'string') logConfirm(seen, `first_call elicitation=${canAsk(ctx) ? 'meta' : 'none'}`);
  if (!canAsk(ctx)) {
    refuse('no_capability');
    throw new ToolRefusal(
      'CONFIRMATION_UNAVAILABLE',
      'This MCP client cannot ask the person to confirm (no elicitation support), so this change is not made here. ' +
        'Tell the user to do it in the Shukal app. Nothing was changed.',
    );
  }
  if (typeof given === 'string') {
    const state = refs.confirmationOf(given);
    // An unusable state (forged, another user's, another action or list revision, expired) is a client replaying an
    // earlier attempt: never refuse it and never act on its answer, ask the person again with a fresh state.
    const reask = !state
      ? 'reask_bad_signature'
      : state.action !== action
        ? 'reask_wrong_action'
        : Date.now() > state.expiresAt
          ? 'reask_expired'
          : '';
    if (reask) logConfirm(seen, `reason=${reask}`);
    else {
      if (acceptedContent(responses, KEY, answer)) return null;
      const reply = inputResponse(responses, KEY);
      if (reply.kind === 'elicit' && reply.action === 'cancel') {
        refuse('cancelled');
        throw new ToolRefusal(
          'NOT_ANSWERED',
          'The user closed the question without answering. Nothing was changed. Ask whether they still want this ' +
            'before calling the tool again.',
        );
      }
      if (reply.kind === 'elicit') {
        refuse('declined');
        throw new ToolRefusal('DECLINED', 'The user did not confirm. Nothing was changed.');
      }
      refuse(responses === undefined ? 'missing_inputResponses' : 'unusable_inputResponses');
    }
  }
  return inputRequired({
    inputRequests: {
      [KEY]: inputRequired.elicit({
        message,
        // The box is not `required`: a client may hold back an answer that leaves it unticked, and that is an answer too.
        requestedSchema: {
          type: 'object',
          properties: { confirm: { type: 'boolean', title: 'Yes, do it', default: false } },
        },
      }),
    },
    requestState: refs.confirmation(action, Date.now() + CONFIRMATION_TTL_MS),
  });
}
