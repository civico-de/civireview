export const DEFAULT_EXEC_TIMEOUT_S = 60;

// $1 is the limit, the rest the argv; arguments stay positional and are never parsed by sh.
const IN_CONTAINER_TIMEOUT =
  't=$1; shift; if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 "$t" "$@"; fi; exec "$@"';

export function probeCommand(argv: string[], seconds = DEFAULT_EXEC_TIMEOUT_S, setup = '') {
  return ['sh', '-c', setup + IN_CONTAINER_TIMEOUT, 'live-probe', String(seconds), ...argv];
}
