import { createServer } from 'node:http';

// A local stand-in for pharn.dev's intake: counts every request and prints one line per error
// group it carries (class, commit, innermost frame) and per commit's request count. RECEIVER_DELAY_MS holds each answer that long.

const port = Number(process.env.RECEIVER_PORT ?? 3199);
const delayMs = Number(process.env.RECEIVER_DELAY_MS ?? 0);
let count = 0;

const server = createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    count += 1;
    let groups = [];
    let traffic = [];
    try {
      ({ groups = [], traffic = [] } = JSON.parse(body));
    } catch {
      process.stdout.write(`request ${String(count)}: not JSON\n`);
    }
    for (const group of groups) {
      const [frame] = group.frames;
      const where = frame?.inApp
        ? `${frame.path}:${String(frame.line)}:${String(frame.column)}`
        : '-';
      process.stdout.write(
        `request ${String(count)} auth=${req.headers.authorization ? 'yes' : 'no'}` +
          ` class=${group.class} origin=${group.origin} commit=${group.commit ?? '-'}` +
          ` count=${String(group.count)} frame=${where}${frame?.unmapped ? ' unmapped' : ''}\n`,
      );
    }
    for (const { commit, requests } of traffic) {
      process.stdout.write(
        `request ${String(count)} traffic commit=${commit ?? '-'} requests=${String(requests)}\n`,
      );
    }
    setTimeout(() => res.writeHead(202).end(), delayMs);
  });
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`receiver on http://127.0.0.1:${String(port)}/api/v1/errors\n`);
});
