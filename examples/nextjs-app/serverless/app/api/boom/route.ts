import { explode } from '../../../lib/thrower';

// A route handler error. Next awaits onRequestError before it sends the 500.
export const dynamic = 'force-dynamic';

export function GET(): Response {
  explode('/api/boom');
}
