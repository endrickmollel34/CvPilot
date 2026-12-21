/** Count body words only. Dashes separate words, while internal hyphens,
 * apostrophes, dotted names and decimal/grouped numbers stay together. */
export function countLetterWords(body: string): number {
  const text = body.normalize('NFC').replace(/(\d),(?=\d{3}\b)/g, '$1');
  return (
    text.match(
      /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’.\u2010\u2011-][\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu,
    )?.length ?? 0
  );
}
