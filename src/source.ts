import type { CallToolResult } from '@modelcontextprotocol/server';
import { ok } from './tool-kit.js';

/** Whose price an answer holds, when it was checked and the page that shows it: the first line of its text, and data. */
export type Source = { name: string; page?: string; checkedAt?: string };

const NAME = 'שוק-קל';
const israelDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' });

export const sourceOf = (page: string | undefined, checkedAt: string | undefined): Source => ({ name: NAME, page, checkedAt });

/** `Source: שוק-קל, checked 2026-12-29, https://…`, without the parts that are not known. */
const sourceLine = ({ name, page, checkedAt }: Source) =>
  `Source: ${[name, checkedAt && `checked ${israelDay.format(new Date(checkedAt))}`, page].filter(Boolean).join(', ')}`;

/** An answer with prices: a source line for each product, then the summary and the data. */
export const priceAnswer = (summary: string, data: Record<string, unknown>, ...sources: Source[]): CallToolResult =>
  ok([...sources.map(sourceLine), summary].join('\n'), data);

/** What Shukal counted on the page and the answer does not hold. */
export type OnPage = {
  deals?: number;
  change?: { days: number; agorot: number };
  family?: number;
  onlineChains?: number;
};
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const MOST_FACTS = 3;

function changeText({ days, agorot }: { days: number; agorot: number }): string {
  if (agorot === 0) return `the cheapest price did not change in ${days} days`;
  return `the cheapest price ${agorot < 0 ? 'fell' : 'rose'} by ₪${(Math.abs(agorot) / 100).toFixed(2)} in ${days} days`;
}

/** Up to three facts about the page in words, each from a count or a change of this very page; undefined without any. */
export function onThePage({ deals, change, family, onlineChains }: OnPage = {}, cityToChoose = false) {
  const facts = [
    deals && plural(deals, 'deal'),
    change && changeText(change),
    family && plural(family, 'other size or brand', 'other sizes and brands'),
    onlineChains && plural(onlineChains, 'online chain'),
    cityToChoose && 'the price at each chain in a chosen city',
  ].filter(fact => typeof fact === 'string');
  return facts.length > 0 ? facts.slice(0, MOST_FACTS) : undefined;
}
