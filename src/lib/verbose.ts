/**
 * Verbose logging flag shared across CLI modules.
 */

import { AsyncLocalStorage } from "node:async_hooks";

let verbose = false;
const privateDiagnostics = new AsyncLocalStorage<boolean>();

/** Public commands can suppress raw debug and verbose text for their own work. */
export function withoutPrivateDiagnostics<T>(run: () => T): T {
  return privateDiagnostics.run(false, run);
}

export function mayPrintPrivateDiagnostics(): boolean {
  return privateDiagnostics.getStore() !== false;
}

export function setVerbose(value: boolean): void {
  verbose = value;
}

export function isVerbose(): boolean {
  return verbose && mayPrintPrivateDiagnostics();
}

/** Print to stderr only when verbose is on. */
export function vlog(message: string): void {
  if (isVerbose()) {
    process.stderr.write(`${message}\n`);
  }
}
