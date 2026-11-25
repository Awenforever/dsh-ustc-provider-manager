/** Single source of truth for the plugin version inside the shipped code.
 *
 * package.json cannot be imported from every carrier (the web client is not a module
 * system we control), so the number lives here and test/meta.test.js keeps package.json,
 * the client constant and the upstream User-Agent in agreement.
 */
export const VERSION = '0.4.102'
