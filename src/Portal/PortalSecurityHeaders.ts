/**
 * Response headers that keep every portal page out of other pages' frames.
 *
 * A page that frames the signed-in portal can hide it and steer a click onto
 * Save changes or Approve (clickjacking). SameSite does not stop a page on
 * another port of the same host, so every page and route answer forbids
 * framing itself: `X-Frame-Options: DENY` for older browsers, CSP
 * `frame-ancestors 'none'` for current ones. Fastify's own early errors (a
 * malformed URL, an over-long path parameter, a request while shutting down)
 * are written before any hook runs and carry neither header; they are bare
 * JSON with nothing to click.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

const CSP = 'content-security-policy';
const NO_FRAMING = "frame-ancestors 'none'";

/**
 * Adds a policy that forbids framing after any policy the route set. A browser
 * enforces every policy a reply carries, so ours holds whatever the route's
 * allow; a directive added inside the route's own policy would not, since the
 * first of two same-named directives wins. Ours is sent once, even when the
 * hook runs again for an error reply.
 * @param existing - The Content-Security-Policy the route set, if any.
 * @returns Our policy alone, or the route's policies followed by ours.
 */
function framePolicy(existing: ReturnType<FastifyReply['getHeader']>): string | string[] {
  const kept = [existing].flat().filter(
    (policy): policy is string => typeof policy === 'string' && policy !== NO_FRAMING,
  );
  return kept.length === 0 ? NO_FRAMING : [...kept, NO_FRAMING];
}

/**
 * Root `onSend` hook that forbids every page from framing the reply.
 * @param _request - The request being answered.
 * @param reply - The reply about to be sent.
 * @param payload - The serialized body, passed through unchanged.
 * @returns The unchanged payload.
 */
export default function forbidFraming(
  _request: FastifyRequest, reply: FastifyReply, payload: unknown,
): Promise<unknown> {
  const existing = reply.getHeader(CSP);
  const policy = framePolicy(existing);
  reply.header('x-frame-options', 'DENY');
  reply.header(CSP, policy);
  return Promise.resolve(payload);
}
