// A worker thread for the CORE-1127 tests: it fails with an uncaught error once it gets a message.
'use strict';

const { parentPort } = require('node:worker_threads');

parentPort.once('message', () => {
  throw new URIError('asked to fail');
});
