/** Names and imported text come from other people, so they must not be able to control the terminal. */
export function printable(line: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what this removes
  return line.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, ' ');
}
