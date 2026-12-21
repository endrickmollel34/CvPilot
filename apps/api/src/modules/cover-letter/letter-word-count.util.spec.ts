import { countLetterWords } from './letter-word-count.util';

describe('letter body word count', () => {
  it.each([
    ['reporting—work', 2],
    ['reporting — work', 2],
    ['review–report', 2],
    ['record-keeping and follow‑up', 3],
    ["I’m ready. I'd welcome a conversation.", 6],
    ['“Dar es Salaam” … (Kigoma).', 4],
    ['1,300 entries at 99.5% accuracy', 5],
    ['— ... ! ? •', 0],
    ['Müller\n\nZoë\tA.B.', 3],
    ['first,second;third', 3],
    ['', 0],
  ] as const)('counts %s', (text, expected) => {
    expect(countLetterWords(text)).toBe(expected);
  });
});
