// The password rules for every place a password is chosen: sign-up, reset,
// the Google "set a password" dialog and admins creating accounts.
// The frontend shows the same rules as a live checklist from
// frontend/src/lib/passwordPolicy.ts; keep the two in step.

export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 128;

/** Who the password is for, so it can't simply be their name or email. */
export type PasswordContext = { email?: string | null; names?: (string | null | undefined)[] };

export type PasswordRule = { id: string; label: string; ok: boolean };

// Words that make a password easy to guess even with numbers and symbols
// added ("Password@123", "Welcome#2024"). Compared against the password's
// letters only, lowercased.
const COMMON_WORDS = new Set([
  'password', 'passw', 'passwd', 'pass', 'pwd', 'welcome', 'letmein', 'admin', 'administrator', 'login',
  'qwerty', 'qwertyuiop', 'asdf', 'asdfgh', 'zxcvbn', 'abc', 'abcd', 'abcdef', 'iloveyou', 'loveyou', 'love',
  'monkey', 'dragon', 'sunshine', 'princess', 'football', 'baseball', 'cricket', 'master', 'shadow', 'superman',
  'batman', 'trustno', 'freedom', 'whatever', 'hello', 'secret', 'changeme', 'default', 'test', 'tester', 'guest',
  'user', 'root', 'india', 'mumbai', 'delhi', 'staad', 'therapy', 'therapist', 'doctor', 'computer',
  'internet', 'google', 'facebook', 'instagram', 'samsung', 'apple', 'summer', 'winter', 'spring', 'autumn',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'qazwsx', 'zaq', 'starwars', 'pokemon', 'naruto', 'killer', 'hunter', 'ranger', 'michael', 'jordan', 'charlie',
  'flower', 'angel', 'baby', 'family', 'friend', 'god', 'jesus', 'krishna', 'ganesh', 'om', 'sairam',
]);

const KEYBOARD_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890'];

/** True when the password has 4+ characters in a row like "abcd", "4321" or "qwer". */
function hasSequence(password: string): boolean {
  const p = password.toLowerCase();
  for (let i = 0; i + 3 < p.length; i++) {
    const chunk = p.slice(i, i + 4);
    if (/^[a-z]{4}$|^[0-9]{4}$/.test(chunk)) {
      const d = chunk.charCodeAt(1) - chunk.charCodeAt(0);
      if ((d === 1 || d === -1) && [2, 3].every((k) => chunk.charCodeAt(k) - chunk.charCodeAt(k - 1) === d)) return true;
    }
    const reversed = chunk.split('').reverse().join('');
    if (KEYBOARD_ROWS.some((row) => row.includes(chunk) || row.includes(reversed))) return true;
  }
  return false;
}

/** True when the password is a common word with only digits/symbols around it. */
function isCommon(password: string): boolean {
  const letters = password.toLowerCase().replace(/[^a-z]/g, '');
  if (!letters) return true; // only digits and symbols
  if (COMMON_WORDS.has(letters)) return true;
  // The same short chunk repeated ("abcabc", "Ab1Ab1Ab1").
  return /^(.{1,4})\1+$/.test(password.toLowerCase());
}

/** The parts of the person's email and name that shouldn't appear in the password. */
function personalParts(ctx: PasswordContext): string[] {
  const parts: string[] = [];
  const local = (ctx.email || '').split('@')[0]?.toLowerCase() || '';
  if (local.length >= 3) parts.push(local);
  for (const piece of local.split(/[._+\-0-9]+/)) if (piece.length >= 3) parts.push(piece);
  for (const name of ctx.names || []) {
    for (const piece of String(name || '').toLowerCase().split(/\s+/)) if (piece.length >= 3) parts.push(piece);
  }
  return Array.from(new Set(parts));
}

function containsPersonal(password: string, ctx: PasswordContext): boolean {
  const p = password.toLowerCase();
  return personalParts(ctx).some((part) => p.includes(part));
}

/** Every rule with whether it passes, in the order they are shown. */
export function passwordRules(password: string, ctx: PasswordContext = {}): PasswordRule[] {
  const filled = password.length > 0;
  return [
    { id: 'length', label: `${MIN_PASSWORD} to ${MAX_PASSWORD} characters`, ok: password.length >= MIN_PASSWORD && password.length <= MAX_PASSWORD },
    { id: 'upper', label: 'An uppercase letter (A–Z)', ok: /[A-Z]/.test(password) },
    { id: 'lower', label: 'A lowercase letter (a–z)', ok: /[a-z]/.test(password) },
    { id: 'number', label: 'A number (0–9)', ok: /[0-9]/.test(password) },
    { id: 'symbol', label: 'A special character, like ! @ # $ % & *', ok: /[^A-Za-z0-9\s]/.test(password) },
    { id: 'spaces', label: 'No spaces', ok: filled && !/\s/.test(password) },
    { id: 'repeat', label: 'No character 3 times in a row (like "aaa")', ok: filled && !/(.)\1\1/i.test(password) },
    { id: 'sequence', label: 'No easy sequences (like "1234", "abcd", "qwer")', ok: filled && !hasSequence(password) },
    { id: 'common', label: 'Not a common password (like "Password@123")', ok: filled && !isCommon(password) },
    { id: 'personal', label: "Doesn't contain your name or email", ok: filled && !containsPersonal(password, ctx) },
  ];
}

/** The first rule the password breaks, as a sentence; null when it passes. */
export function passwordPolicyError(password: string, ctx: PasswordContext = {}): string | null {
  const failed = passwordRules(password, ctx).find((r) => !r.ok);
  if (!failed) return null;
  switch (failed.id) {
    case 'length':
      return password.length > MAX_PASSWORD
        ? `Use at most ${MAX_PASSWORD} characters.`
        : `Use at least ${MIN_PASSWORD} characters.`;
    case 'upper': return 'Add an uppercase letter (A–Z).';
    case 'lower': return 'Add a lowercase letter (a–z).';
    case 'number': return 'Add a number (0–9).';
    case 'symbol': return 'Add a special character, like ! @ # $ % & *.';
    case 'spaces': return "Passwords can't contain spaces.";
    case 'repeat': return "Don't repeat the same character 3 times in a row.";
    case 'sequence': return 'Avoid easy sequences like "1234", "abcd" or "qwer".';
    case 'common': return 'That password is too common and easy to guess. Choose something less predictable.';
    case 'personal': return "Don't use your name or email address in your password.";
    default: return 'Choose a stronger password.';
  }
}
