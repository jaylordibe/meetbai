import { createHash } from 'node:crypto';

/** Only this hash is stored. The token itself exists in the page address given to the provider. */
export const hashMediaToken = (token: string): Buffer => createHash('sha256').update(token).digest();
