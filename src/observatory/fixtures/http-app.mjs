// A server that answers every path with 200, except /crash, which throws outside the handler.
import { createServer } from 'node:http';

const server = createServer((req, res) => {
  if (req.url === '/crash') {
    setImmediate(() => {
      throw new RangeError('crash');
    });
    return;
  }
  res.end('ok');
});
server.listen(0, '127.0.0.1', () => {
  console.error('port', server.address().port);
});
