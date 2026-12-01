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

/** How long a confirmation question stays answerable. */
export const CONFIRMATION_TTL_MS = 5 * 60_000;

export const stale = () =>
  new ToolRefusal(
    'CONFIRMATION_STALE',
    'That confirmation is for another state of the list, was already used, or expired. Nothing was changed. Call ' +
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
  action: string,
  message: string,
): InputRequiredResult | null {
  if (!canAsk(ctx))
    throw new ToolRefusal(
      'CONFIRMATION_UNAVAILABLE',
      'This MCP client cannot ask the person to confirm (no elicitation support), so this change is not made here. ' +
        'Tell the user to do it in the Shukal app. Nothing was changed.',
    );
  const given = ctx.mcpReq.requestState();
  if (typeof given === 'string') {
    const state = refs.confirmationOf(given);
    if (!state || state.action !== action || Date.now() > state.expiresAt) throw stale();
    const responses = ctx.mcpReq.inputResponses;
    if (acceptedContent(responses, KEY, answer)) return null;
    if (inputResponse(responses, KEY).kind === 'elicit')
      throw new ToolRefusal('DECLINED', 'The user did not confirm. Nothing was changed.');
  }
  return inputRequired({
    inputRequests: {
      [KEY]: inputRequired.elicit({
        message,
        requestedSchema: {
          type: 'object',
          properties: { confirm: { type: 'boolean', title: 'Yes, do it', default: false } },
          required: ['confirm'],
        },
      }),
    },
    requestState: refs.confirmation(action, Date.now() + CONFIRMATION_TTL_MS),
  });
}
