/** Runs once when the Node.js server starts: installs the revocation hook and restores the device registry. */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./lib/revocation');
    await import('./lib/device-store');
  }
}
