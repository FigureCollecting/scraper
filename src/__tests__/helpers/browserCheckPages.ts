/**
 * Synthetic browser-check pages: the titles, wording and marker names of the real ones, nothing else.
 * Written by hand; no stored page is copied here.
 */

/** The button page: a "human-signals" library and a pair of challenge scripts. */
export const CHECK_BUTTON =
  '<!DOCTYPE html><html lang="en"><head><script id="human-signals-library" async src="https://cdn.shopify.com/shopifycloud/perf-kit/human-signals-0.0.0.iife.min.js"></script>' +
  '<title>Verify your browser</title></head><body><main><h1>Quick security check</h1><p>Confirm you’re human to continue.</p>' +
  '<button id="start" class="verify" type="button">Verify</button></main>' +
  '<script id="challenge-data" type="application/json">{}</script><script id="challenge-worker" type="text/plain"></script></body></html>';

/** The same page without the library: only the pair of challenge scripts marks it. */
export const CHECK_PLAIN =
  '<!DOCTYPE html><html lang="en"><head><title>Browser verification</title></head><body><main><h1>Verifying your browser</h1>' +
  '<p>One quick check before you continue.</p><button id="start" type="button">Continue</button></main>' +
  '<script id="challenge-data" type="application/json">{}</script><script id="challenge-worker" type="text/plain"></script></body></html>';

/** The small page with a Turnstile widget. */
export const CHECK_TURNSTILE =
  '<!DOCTYPE html><html><head><title>Verify your browser</title></head><body><h1>Verify your browser</h1>' +
  '<script>import("https://challenges.cloudflare.com/turnstile/v0/api.js")</script></body></html>';

/** The library alone as the marker. */
export const CHECK_LIBRARY =
  '<!DOCTYPE html><html><head><script id="human-signals-library" src="/human-signals.js"></script><title>Verify your browser</title></head>' +
  '<body><h1>Quick security check</h1></body></html>';

/** The page Cloudflare serves under the platform's own template. */
export const CHECK_CONNECTION =
  '<!DOCTYPE html><html><head><title>Verifying your connection...</title></head><body><h1>Your connection needs to be verified before you can proceed</h1>' +
  '<script>window._cf_chl_opt={}</script></body></html>';

export const CHECKS: readonly [name: string, page: string][] = [
  ['the button page', CHECK_BUTTON],
  ['the page without the library', CHECK_PLAIN],
  ['the Turnstile page', CHECK_TURNSTILE],
  ['the library page', CHECK_LIBRARY],
  ['the connection page', CHECK_CONNECTION],
];

/** `page` at the size of the real ones: `title` characters of style before its title, `body` before its h1 and markers. */
export const padded = (page: string, title: number, body: number): string =>
  page.replace('<head>', `<head><style>${'a{} '.repeat(title / 4)}</style>`).replace('<body>', `<body><style>${'b{} '.repeat(body / 4)}</style>`);

const PRODUCT_TEXT = 'Verify your browser. Quick security check. Confirm you’re human to continue. Browser verification.';

/** Real answers that carry some of the same words or scripts, and are not checks. */
export const NOT_CHECKS: readonly [name: string, page: string][] = [
  ['a product .js whose description has the wording', JSON.stringify({ id: 1, title: 'Figure', description: `<title>Verify your browser</title>${PRODUCT_TEXT}<i id='challenge-data'></i><i id='challenge-worker'></i>` })],
  ['a products.json page with the wording', JSON.stringify({ products: [{ id: 1, title: 'Verify your browser', body_html: PRODUCT_TEXT }] })],
  ['a product page with the wording in its text', `<html><head><title>Figure - Example Store</title><link href="https://cdn.shopify.com/s/x.css"></head><body><h1>Figure</h1><p>${PRODUCT_TEXT}</p></body></html>`],
  ['a product page that loads the library and a Turnstile form', '<html><head><script id="human-signals-library" src="/x.js"></script><title>Figure - Example Store</title></head><body><h1>Figure</h1><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body></html>'],
  ['an article with the title and no marker', '<html><head><title>Verify your browser</title></head><body><h1>How to verify your browser</h1></body></html>'],
  ['a page with only one of the two challenge scripts', '<html><head><title>Browser verification</title></head><body><script id="challenge-data" type="application/json">{}</script></body></html>'],
  ...([
    ['an svg', '<svg><title>Verify your browser</title></svg>'],
    ['a script', '<script>var t = "<title>Verify your browser</title><h1>Quick security check</h1>"</script>'],
    ['a comment', '<!-- <title>Verify your browser</title><h1>Quick security check</h1> -->'],
    ['a second title and h1', '<h1>Figure</h1><title>Verify your browser</title><h1>Quick security check</h1>'],
    ['a second title before the h1', '<title>Verify your browser</title>'],
    ['a template','<template><h1>Quick security check</h1></template>'],
  ] as const).map(([where, part]): [string, string] => [
    `a product page with the check's title or h1 in ${where}`,
    `<html><head><title>Figure - Example Store</title></head><body>${part}<h1>Figure</h1><i id="challenge-data"></i><i id="challenge-worker"></i></body></html>`,
  ]),
  ['a page without a title whose svg has the check\'s title', '<html><body><svg><title>Verify your browser</title></svg><i id="challenge-data"></i><i id="challenge-worker"></i></body></html>'],
  ['an empty body', ''],
];
