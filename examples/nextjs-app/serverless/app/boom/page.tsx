import { countRequest } from '@pharn-dev/phargus/pharn';
import { explode } from '../../lib/thrower';

// A Server Component render error. Next does not await onRequestError for it: the 500 is sent first.
export const dynamic = 'force-dynamic';

export default async function Page() {
  countRequest();
  await Promise.resolve();
  explode('/boom');
}
