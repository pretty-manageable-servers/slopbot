const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', ' thousand', ' million', ' billion', ' trillion'];
const ORDINAL_ENDINGS: Record<string, string> = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
const UNITS: Record<string, [string, string]> = {
  KB: ['kilobyte', 'kilobytes'], MB: ['megabyte', 'megabytes'], GB: ['gigabyte', 'gigabytes'], TB: ['terabyte', 'terabytes'], PB: ['petabyte', 'petabytes'],
  KiB: ['kibibyte', 'kibibytes'], MiB: ['mebibyte', 'mebibytes'], GiB: ['gibibyte', 'gibibytes'], TiB: ['tebibyte', 'tebibytes'],
  ms: ['millisecond', 'milliseconds'], kHz: ['kilohertz', 'kilohertz'], MHz: ['megahertz', 'megahertz'], GHz: ['gigahertz', 'gigahertz'],
};

// Not glued to a word, path, version, IP or time; digits and a unit/percent/ordinal suffix belong to the match.
const NUMBER = new RegExp(`(?<![\\w.:/-])(\\$)?(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?(%|(?:st|nd|rd|th)\\b|\\s?(?:${Object.keys(UNITS).join('|')})\\b)?(?!\\w|\\.\\d|:\\d|,\\d)`, 'g');

function below1000(n: number): string {
  const hundreds = n >= 100 ? `${ONES[Math.floor(n / 100)]} hundred` : '';
  const rest = n % 100;
  const tail = rest === 0 ? '' : rest < 20 ? ONES[rest]! : `${TENS[Math.floor(rest / 10)]}${rest % 10 ? `-${ONES[rest % 10]}` : ''}`;
  return [hundreds, tail].filter(Boolean).join(' ');
}

/** Cardinal words for a non-negative integer below 10^15. */
function words(n: number): string {
  if (n === 0) return 'zero';
  const parts: string[] = [];
  for (let scale = 0; n > 0; scale++, n = Math.floor(n / 1000)) if (n % 1000) parts.unshift(below1000(n % 1000) + SCALES[scale]);
  return parts.join(' ');
}

function ordinal(n: number): string {
  return words(n).replace(/[a-z]+$/, last => ORDINAL_ENDINGS[last] ?? (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`));
}

/** Rewrites numbers that the speech model misreads as English words. Plain integers, versions, IPs, times and identifiers stay. */
export function speechText(text: string): string {
  return text.replace(NUMBER, (match, dollar: string | undefined, whole: string, fraction: string | undefined, suffix: string | undefined) => {
    const digits = whole.replaceAll(',', '');
    if (digits.length > 15) return match;
    const n = Number(digits);
    const decimal = fraction ? ` point ${[...fraction].map(d => ONES[Number(d)]).join(' ')}` : '';
    if (dollar) {
      if (suffix || (fraction && fraction.length > 2)) return match;
      const cents = fraction ? Number(fraction.padEnd(2, '0')) : 0;
      const dollars = `${words(n)} ${n === 1 ? 'dollar' : 'dollars'}`;
      return cents ? `${n ? `${dollars} and ` : ''}${words(cents)} ${cents === 1 ? 'cent' : 'cents'}` : dollars;
    }
    if (suffix === '%') return `${words(n)}${decimal} percent`;
    if (suffix && /^[a-z]/.test(suffix)) return fraction ? match : ordinal(n);
    if (suffix) {
      const [singular, plural] = UNITS[suffix.trim()]!;
      return `${words(n)}${decimal} ${n === 1 && !fraction ? singular : plural}`;
    }
    return fraction || whole.includes(',') ? `${words(n)}${decimal}` : match;
  });
}
