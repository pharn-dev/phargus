// Ends in the way argv[2] names, once stdin closes. Its exit code tells the test which way it took.
const fail = () => {
  throw new RangeError('a message that must not be sent');
};
const ways = {
  rejection: () => void Promise.reject(new RangeError('a message that must not be sent')),
  'exit-now': () => {
    process.on('uncaughtException', () => process.exit(3));
    fail();
  },
  'exit-later': () => {
    process.on('uncaughtException', () => setTimeout(() => process.exit(4), 5));
    fail();
  },
  close: () => {
    process.exitCode = 5;
    process.on('uncaughtException', () => {
      const { close } = require('pharn-node-diagnostics/observatory');
      setTimeout(() => void close(), 5);
    });
    fail();
  },
  // Nothing is left to do after the call: the process ends on its own.
  handled: () => require('pharn-node-diagnostics/agent').captureError(new RangeError('handled')),
};

const way = process.argv[2];
if (way === 'startup') {
  // Blocks before the agent has read its config, while the observatory's thread starts.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  fail();
}
// The agent installs this once it runs.
const running = () => Object.hasOwn(globalThis, Symbol.for('pharn-node-diagnostics.captureError'));
process.stdin.resume().on('end', () => {
  const timer = setInterval(() => {
    if (!running()) return;
    clearInterval(timer);
    ways[way]();
  }, 5);
});
