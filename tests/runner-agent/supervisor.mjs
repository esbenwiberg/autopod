import { spawn } from 'node:child_process';

const [binary, custody, ...args] = process.argv.slice(2);
const watchdog = spawn(binary, args, { cwd: custody, stdio: ['pipe', 'ignore', 'inherit'] });
watchdog.stdin.on('error', () => {});
watchdog.on('exit', (code, signal) => {
  process.send({ code, signal });
  process.disconnect();
});
process.on('message', (frame) => watchdog.stdin.write(frame));
