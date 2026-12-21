/** Shared by the letter preview and PDF. Keep non-postal addresses as entered. */
export function senderContactLines(input: {
  senderAddress?: string | null;
  location?: string;
  email?: string;
  phone?: string;
}): string[] {
  const address = input.senderAddress?.trim() || input.location?.trim() || '';
  const lines = address
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const box = /^p\.?\s*o\.?\s*box\s*(?:no\.?\s*)?(\d+)(?:[,\s]+(.+))?$/i.exec(lines[0] ?? '');
  if (box) {
    const inline = box[2]?.trim();
    lines[0] = 'P.O Box ' + box[1];
    if (inline) lines.splice(1, 0, inline);
    // Use an explicit region first. Fall back only to a simple location from the CV.
    const location = input.location?.replace(/,\s*Tanzania\.?$/i, '').trim();
    if (
      lines.length === 1 &&
      location &&
      !/[,\d\n]/.test(location) &&
      !/^Tanzania$/i.test(location)
    ) {
      lines.push(location);
    }
    if (lines.length === 3 && /^Tanzania\.?$/i.test(lines[2]!)) lines.pop();
    if (lines.length === 2 && !lines[1]!.includes('@')) {
      const region = lines[1]!.replace(/,\s*Tanzania\.?$/i, '');
      lines.splice(0, 2, lines[0] + ' ' + region);
    }
  }
  const email = input.email?.trim();
  const phone = input.phone?.trim();
  if (email && !lines.some((line) => line.toLowerCase() === email.toLowerCase())) lines.push(email);
  if (phone && (!box || !email) && !lines.includes(phone)) lines.push(phone);
  return lines;
}
