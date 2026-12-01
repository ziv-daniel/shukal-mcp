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

/**
 * Asks the person, not the model: a multi-round-trip elicitation the client shows to the user (2026-07-28 MRTR).
 * Returns null once the person accepted this exact action, else the input-required result to return. The action is
 * bound into a signed requestState, so an answer given for one list or set of items cannot confirm another.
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
  const state = refs.confirmation(action);
  const responses = ctx.mcpReq.inputResponses;
  if (ctx.mcpReq.requestState() === state) {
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
    requestState: state,
  });
}
