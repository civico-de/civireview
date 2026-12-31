import { expect, test } from 'bun:test';
import { dockerAvailable } from '../src/evidence/ab/exec.ts';

function daemonAnsweringOn(attempt: number) {
  let calls = 0;
  const execFn = async () => ({
    exitCode: ++calls >= attempt ? 0 : 1,
    stdout: '',
    stderr: 'Cannot connect to the Docker daemon',
  });
  return { execFn, calls: () => calls };
}

test.each([
  [1, true, 1],
  [3, true, 3],
  [4, false, 3],
])('a daemon answering on attempt %i: available=%p after %i calls', async (attempt, ok, calls) => {
  const daemon = daemonAnsweringOn(attempt);
  expect(await dockerAvailable(daemon.execFn, [1, 1])).toBe(ok);
  expect(daemon.calls()).toBe(calls);
});
