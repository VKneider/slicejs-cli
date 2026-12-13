/**
 * Terminal & agent-environment detection shared across CLI commands.
 */

export function isInteractive() {
  return Boolean(
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    !process.env.CI &&
    process.env.SLICE_AGENT !== '1'
  );
}

export function isAgentEnvironment() {
  return Boolean(
    !process.stdout.isTTY ||
    process.env.CI ||
    process.env.SLICE_AGENT === '1'
  );
}

export function hasMachineOutputFlag(argv = process.argv) {
  return argv.includes('--json') || argv.includes('--stdout');
}

export function shouldSuppressUpdateNotice(argv = process.argv, globalOpts = {}) {
  if (globalOpts.versionCheck === false || globalOpts.noVersionCheck === false) {
    return true;
  }
  if (hasMachineOutputFlag(argv)) {
    return true;
  }
  return isAgentEnvironment();
}
