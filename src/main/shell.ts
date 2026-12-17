/**
 * Quotes a single shell argument using POSIX single-quote escaping.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Joins command tokens into a shell command string where every token is
 * safely quoted.
 */
export function joinCommand(tokens: string[]): string {
  return tokens.map(shellQuote).join(' ')
}
