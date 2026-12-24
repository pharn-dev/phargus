/** An error message with what must not leave the process (CORE-1136). */
export type MessageMarker = {
  kind: string;
  message: string;
  /** The parts of `message` that may appear in no exported body. */
  planted: string[];
};

// Every value below is invented, and each one shaped like a secret is put together at run time, so no
// secret scanner reads this file as holding one.
const join = (...parts: string[]): string => parts.join('');
const MIXED = 'aB3d'.repeat(9);
const HEX = '9f86d081'.repeat(8);
const JWT = [join('ey', 'JhbGciOiJIUzI1NiJ9'), join('ey', 'JzdWIiOiI0MiJ9'), MIXED].join('.');
const BASIC = Buffer.from('marker:marker').toString('base64');
const CARD = ['4111', '1111', '1111', '1111'];
const PEM_BODY = ['MIIEowIBAAKCAQEA', MIXED, 'QUJDREVGR0hJSktM'].join('\n');

/** One message for each key prefix the redaction knows. Only letters follow it: the prefix decides. */
const PREFIXED: MessageMarker[] = [
  ['s', 'k-'],
  ['s', 'k_live_'],
  ['p', 'k_test_'],
  ['r', 'k_live_'],
  ['wh', 'sec_'],
  ['gh', 'p_'],
  ['gh', 'o_'],
  ['gh', 's_'],
  ['gh', 'u_'],
  ['gh', 'r_'],
  ['github', '_pat_'],
  ['gl', 'pat-'],
  ['xo', 'xb-'],
  ['np', 'm_'],
  ['py', 'pi-'],
  ['AK', 'IA'],
  ['AS', 'IA'],
  ['AI', 'za'],
  ['ya', '29.'],
  ['S', 'G.'],
].map((parts) => {
  const planted = join(...parts, 'QwErTyMarker');
  return {
    kind: `key prefix ${join(...parts)}`,
    message: `the call with ${planted} was refused`,
    planted: [planted, 'QwErTyMarker'],
  };
});

export const MESSAGE_MARKERS: readonly MessageMarker[] = [
  {
    kind: 'email',
    message: 'Duplicate entry "alice.marker@example.com" for key "users.email"',
    planted: ['alice.marker@example.com', 'alice.marker', 'example.com'],
  },
  {
    kind: 'IPv4',
    message: 'connect ECONNREFUSED 10.20.30.40:5432',
    planted: ['10.20.30.40', '5432'],
  },
  {
    kind: 'IPv6',
    message: 'connect ETIMEDOUT 2001:db8:85a3::8a2e:370:7334 from [fe80::1]:443',
    planted: ['2001:db8', '8a2e:370:7334', 'fe80'],
  },
  {
    kind: 'UUID',
    message: 'no user 3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
    planted: ['3f2b8c1e', '1c2d3e4f5a6b'],
  },
  { kind: 'JWT', message: `jwt malformed: ${JWT}`, planted: [JWT, ...JWT.split('.')] },
  {
    kind: 'bearer',
    message: 'request failed with Bearer abcdefmarker',
    planted: ['abcdefmarker'],
  },
  { kind: 'basic', message: `refused Basic ${BASIC}`, planted: [BASIC, BASIC.replace(/=+$/, '')] },
  {
    kind: 'authorization header',
    message: 'headers: Authorization: Digest username=marker, realm=inner\nstatus 401',
    planted: ['Digest', 'marker', 'inner'],
  },
  {
    kind: 'authorization header in JSON',
    message: '{"proxy-authorization":"Custom marker value","retry":true}',
    planted: ['Custom', 'marker'],
  },
  {
    kind: 'cookie',
    message: 'bad request, cookie: theme=dark; sid=marker words',
    planted: ['theme', 'marker', 'words'],
  },
  {
    kind: 'set-cookie',
    message: 'Set-Cookie: sid=marker; Path=/; HttpOnly\nnext line',
    planted: ['sid', 'marker', 'HttpOnly'],
  },
  ...PREFIXED,
  {
    kind: 'labelled value',
    message:
      'login failed: password=hunter user_token: opensesame, api key: swordfish secret key: tuna',
    planted: ['hunter', 'opensesame', 'swordfish', 'tuna'],
  },
  {
    kind: 'labelled value in JSON',
    message: '{"dbPassword": "correct horse \\"battery\\" staple", "client_secret":"letmein"}',
    planted: ['correct', 'horse', 'battery', 'staple', 'letmein'],
  },
  {
    kind: 'labelled value in escaped JSON',
    message: 'body: "{\\"passphrase\\":\\"correct horse\\",\\"otp\\":1234}"',
    planted: ['correct', 'horse', '1234'],
  },
  {
    kind: 'labelled value after =>',
    message: "{ 'secret' => 'open sesame', :pin => 4321 }",
    planted: ['open', 'sesame', '4321'],
  },
  {
    kind: 'short secret with a label',
    message: 'bad credentials: x7Kq',
    planted: ['x7Kq'],
  },
  {
    kind: 'credentials in a URL',
    message: `cannot reach ${join('postgres', '://marker:hunter', '@db.internal/app')}`,
    planted: ['marker', 'hunter', 'db.internal'],
  },
  { kind: 'card', message: `card ${CARD.join('')} declined`, planted: [CARD.join(''), '4111'] },
  {
    kind: 'card with spaces',
    message: `card ${CARD.join(' ')} declined`,
    planted: [CARD.join(' '), '4111', '1111'],
  },
  {
    kind: 'card with dashes',
    message: `card ${CARD.join('-')} declined`,
    planted: [CARD.join('-'), '4111', '1111'],
  },
  {
    kind: 'card with spaced dashes',
    message: `card ${CARD.join(' - ')} declined`,
    planted: ['4111', '1111'],
  },
  {
    kind: 'phone',
    message: 'cannot text +1 (555) 010-4477 or +48 601 002 003',
    planted: ['555', '010', '4477', '601', '002', '003'],
  },
  { kind: 'SSN', message: 'invalid ssn 078-05-1120', planted: ['078', '1120'] },
  {
    kind: 'IBAN',
    message: 'invalid IBAN DE89370400440532013000 or DE89 3704 0044 0532 0130 00',
    planted: ['DE89', '3704', '0532'],
  },
  {
    kind: 'PEM private key',
    message: `cannot parse ${join('-----BEGIN RSA PRIV', 'ATE KEY-----')}\n${PEM_BODY}\n${join('-----END RSA PRIV', 'ATE KEY-----')} here`,
    planted: ['MIIEowIBAAKCAQEA', MIXED, 'QUJDREVGR0hJSktM', 'BEGIN'],
  },
  { kind: 'long hex', message: `no session ${HEX}`, planted: [HEX, '9f86d081'] },
  {
    kind: 'file path',
    message: "ENOENT: no such file or directory, open '/srv/marker/customers.db'",
    planted: ['/srv', 'marker', 'customers'],
  },
  {
    kind: 'URL with a query string',
    message: 'GET https://api.example.com/users/marker?email=bob%40example.org failed',
    planted: ['api.example.com', 'marker', 'bob', 'example.org'],
  },
];
