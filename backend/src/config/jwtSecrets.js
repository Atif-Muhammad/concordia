/**
 * The secrets that sign and check login tokens. They must come from the environment (.env): with a default
 * written in the code, anyone who has read the code could sign their own login token, even a super admin one.
 * The server refuses to start without them (see assertJwtSecrets in server.js).
 */
// Values that used to be written in the code: they are public, so they are refused like a missing secret
const KNOWN_PUBLIC_VALUES = new Set([
  'supersecretjwtsecretkey_concordia_2026',
  'supersecretrefreshkey_concordia_2026',
]);
const MIN_LENGTH = 32;
const HOW_TO = 'Set it in backend/.env to a long random string (for example the output of '
  + '`node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"`) and restart the server.';

const read = (name) => {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is not set. ${HOW_TO}`);
  if (KNOWN_PUBLIC_VALUES.has(value)) throw new Error(`${name} is the old default that was written in the code, so anyone can sign logins with it. ${HOW_TO}`);
  if (value.length < MIN_LENGTH) throw new Error(`${name} is too short (under ${MIN_LENGTH} characters). ${HOW_TO}`);
  return value;
};

const accessSecret = () => read('JWT_SECRET');
const refreshSecret = () => read('JWT_REFRESH_SECRET');

/** Throws with a clear message when a secret is missing. Call once at startup. */
function assertJwtSecrets() {
  accessSecret();
  refreshSecret();
}

module.exports = { accessSecret, refreshSecret, assertJwtSecrets };
