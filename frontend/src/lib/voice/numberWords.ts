// Spell out numbers in English text for the ZONOS3 voice.
//
// ZONOS3's browser build does no text normalisation, and tested on 2026-12-03
// it skips English digits: "You scored 12 out of 15. 7 plus 5 equals 12." came
// out 2.3 s long, the same sentence written in words 4.4 s. Browser voices read
// digits fine, so this runs on the ZONOS3 path only. (Hindi digits produced
// the same length as Hindi number words in that test, so Hindi is left alone.)
//
// Pure (no DOM), so it can be tested under plain Node.

const ONES = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen',
]
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']
const SCALES: [number, string][] = [
  [1e12, 'trillion'],
  [1e9, 'billion'],
  [1e6, 'million'],
  [1e3, 'thousand'],
]

function under1000(n: number): string {
  const parts: string[] = []
  if (n >= 100) {
    parts.push(`${ONES[Math.floor(n / 100)]} hundred`)
    n %= 100
    if (n) parts.push('and')
  }
  if (n >= 20) {
    parts.push(TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : ''))
  } else if (n > 0 || parts.length === 0) {
    parts.push(ONES[n])
  }
  return parts.join(' ')
}

/** 0 → "zero", 1205 → "one thousand two hundred and five". */
export function integerToWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) return String(n)
  if (n < 1000) return under1000(n)
  const parts: string[] = []
  let rest = n
  for (const [size, name] of SCALES) {
    if (rest >= size) {
      parts.push(`${integerToWords(Math.floor(rest / size))} ${name}`)
      rest %= size
    }
  }
  if (rest) parts.push(rest < 100 ? `and ${under1000(rest)}` : under1000(rest))
  return parts.join(' ')
}

const ORDINAL_IRREGULAR: Record<string, string> = {
  one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth',
}

function ordinal(words: string): string {
  const m = words.match(/^(.*?)([a-z]+)$/)
  if (!m) return words
  const [, head, last] = m
  if (ORDINAL_IRREGULAR[last]) return head + ORDINAL_IRREGULAR[last]
  if (last.endsWith('y')) return `${head}${last.slice(0, -1)}ieth`
  return `${head}${last}th`
}

/**
 * Replace every number written in digits with words: "12" → "twelve",
 * "1,500" → "one thousand five hundred", "3.5" → "three point five",
 * "2nd" → "second". Letters around the digits are left as they are.
 */
export function spellNumbersEn(text: string): string {
  return text.replace(
    /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(st|nd|rd|th)?\b/gi,
    (_m, int: string, frac: string | undefined, suffix: string | undefined) => {
      const n = Number(int.replace(/,/g, ''))
      // Very long digit runs (phone numbers, codes) read digit by digit.
      let words = Number.isSafeInteger(n) && int.replace(/,/g, '').length <= 12
        ? integerToWords(n)
        : int.replace(/,/g, '').split('').map((d) => ONES[Number(d)]).join(' ')
      if (frac) words += ` point ${frac.split('').map((d) => ONES[Number(d)]).join(' ')}`
      else if (suffix) words = ordinal(words)
      return words
    }
  )
}
