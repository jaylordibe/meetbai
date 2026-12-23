const MEETING_CODE = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/;

export class InvalidMeetingUrlError extends Error {}

/**
 * Accepts only a Google Meet room link and rebuilds it from its code, so the value handed to a
 * provider can never carry another host, credentials, a port or query parameters.
 */
export function normalizeMeetingUrl(input: string): string {
  const url = URL.parse(input.trim());
  if (
    url === null ||
    url.protocol !== 'https:' ||
    url.host !== 'meet.google.com' ||
    url.username !== '' ||
    url.password !== '' ||
    !MEETING_CODE.test(url.pathname)
  ) {
    throw new InvalidMeetingUrlError('Expected a Google Meet link such as https://meet.google.com/abc-defg-hij');
  }
  return `https://meet.google.com${url.pathname.replace(/\/$/, '')}`;
}
