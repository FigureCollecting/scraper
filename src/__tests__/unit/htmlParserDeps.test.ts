/**
 * The HTML parser cheerio reads every page with. Pins the fix for GHSA-wp8c-jm64-5g84 (parse5 >= 7.0.0 < 8.1.1,
 * High: two lone low surrogates in a row make the tokenizer emit code point 0x110000, so String.fromCodePoint
 * throws and the page cannot be parsed). cheerio 1.2.0, the newest, still asks for parse5 ^7, so package.json
 * overrides it to 8.1.1 (css-what is already overridden to 8.1.0 for its own advisories). Both are ES-module-only:
 * the service loads them natively (Node 24), and jest.config.cjs transforms them for the CJS test runtime.
 * The rest pins what the override must keep: the same tree, selectors, entities, serialisation and streaming.
 * Drop the override once cheerio itself depends on parse5 >= 8.1.1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load, stringStream } from 'cheerio';
import { parse as parseSelector, stringify as stringifySelector } from 'css-what';
import { holdsProduct } from '../../trial/trialReport';

const ROOT = join(__dirname, '..', '..', '..');
const FLOORS: Record<string, string> = { parse5: '8.1.1', 'css-what': '8.1.0' };
const atLeast = (v: string, min: string): boolean => {
  const a = v.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

describe('HTML parser dependencies (parse5, css-what)', () => {
  describe('every copy is at or above the fixed version', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { overrides: Record<string, unknown> };
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
    it.each(Object.entries(FLOORS))('%s >= %s in the lockfile, in node_modules and in the overrides', (name, min) => {
      const copies = Object.entries(lock.packages).filter(([k]) => k.endsWith(`node_modules/${name}`));
      expect(copies.length).toBeGreaterThanOrEqual(1);
      expect(copies.filter(([, v]) => !atLeast(v.version ?? '0', min)).map(([k, v]) => `${k}@${v.version}`)).toEqual([]);
      const installed = (JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
      expect(atLeast(installed, min)).toBe(true);
      expect(pkg.overrides[name]).toBe(min);
    });
  });

  describe('GHSA-wp8c-jm64-5g84: lone low surrogates are text, not a parser crash', () => {
    it.each([
      ['two lone low surrogates', '\uDC00\uDC00'],
      ['a run of 64000', '\uDC00'.repeat(64000)],
      ['a low surrogate before a pair', '\uDC00\uD83D\uDE00'],
    ])('%s', (_name, s) => {
      expect(load(`<p>${s}</p>`)('p').text()).toBe(s);
    });

    it('a store page that carries them is still read (the trial reader, the one cheerio caller)', () => {
      const url = 'https://shop.example/products/figure';
      const html = `<html><head><link rel="canonical" href="${url}"><script type="application/ld+json">{"@type":"Product","name":"Figure"}</script></head>`
        + `<body><h1>Figure \uDC00\uDC00</h1></body></html>`;
      expect(holdsProduct('solaris', url, html)).toBe(true);
    });
  });

  describe('css-what: deep selectors parse and serialise without overflowing the stack', () => {
    it('a selector nested 20000 deep round-trips', () => {
      const deep = `${':not('.repeat(20000)}.zz${')'.repeat(20000)}`;
      expect(stringifySelector(parseSelector(deep))).toBe(deep);
    });
  });

  // domutils 3.2.2 has six advisories (GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr High) and no fixed 3.x; cheerio 1.2.0
  // does not run on 4.x, so package.json overrides it with a build of 3.2.2 that carries the fixes. Drop the override once
  // cheerio depends on domutils 4.
  describe('domutils: every copy is the fixed build of 3.2.2', () => {
    const FIXED = { name: '@figurecollecting/domutils', version: '3.2.3' };
    const read = (...p: string[]) => JSON.parse(readFileSync(join(ROOT, ...p), 'utf8'));

    it('in the lockfile, in node_modules and in the overrides', () => {
      const packages = read('package-lock.json').packages as Record<string, { name?: string; version?: string }>;
      const copies = Object.entries(packages).filter(([k]) => k.endsWith('node_modules/domutils'));
      expect(copies.map(([k, v]) => [k, v.name, v.version])).toEqual([['node_modules/domutils', FIXED.name, FIXED.version]]);
      expect(read('node_modules', 'domutils', 'package.json')).toMatchObject(FIXED);
      expect(read('package.json').overrides.domutils).toBe(`npm:${FIXED.name}@${FIXED.version}`);
    });

    it('.find() on many nodes below deep ancestors takes steps in proportion to the page, not to its square', () => {
      const steps = [40, 80, 160].map((n) => {
        const $ = load('<b>'.repeat(n) + '<i><span></span></i>'.repeat(n), { xml: true });
        let reads = 0;
        $('*').each((_i, el) => {
          const { parent } = el;
          Object.defineProperty(el, 'parent', { get: () => (reads++, parent) });
        });
        const context = $('i');
        reads = 0;
        expect(context.find('span')).toHaveLength(n);
        return reads;
      });
      expect(steps[0]).toBeGreaterThan(0);
      expect(steps[1] / steps[0]).toBeLessThan(2.5);
      expect(steps[2] / steps[1]).toBeLessThan(2.5);
    });

    it('.text() of a page nested 20000 deep does not overflow the stack', () => {
      expect(load(`${'<b>'.repeat(20000)}x`, { xml: true }).root().text()).toBe('x');
    });
  });

  describe('the cheerio tree is unchanged', () => {
    const $ = load(`<!doctype html><html><head><title>T &amp; t</title><meta property="og:image" content="https://x.example/a.jpg"></head><body>
<h1><span itemprop="name">フィギュア 😀 &lt;1/7&gt;&nbsp;Scale</span></h1>
<table class="prod-spec"><tr><th>JAN</th><td><span itemprop="gtin13">4580590171234</span></td></tr><tr><th>Maker</th><td>Good&#x20;Smile</td></tr></table>
<p class="b">x</p><p class="c">y</p>
<b>1<i>2</b>3</i>
<p><b><b><b><b>deep</b></b></b></b></p>
<table><tr><td>cell</td></tr>stray</table>
<template><li>t</li></template><br><img src="i.png"></body></html>`);

    it('decodes entities, kana, an astral emoji and &nbsp;', () => {
      expect($('title').text()).toBe('T & t');
      expect($('[itemprop="name"]').text()).toBe('フィギュア 😀 <1/7>\u00a0Scale');
    });

    it('matches attribute, nth-child and :not() selectors', () => {
      expect($('meta[property="og:image"]').attr('content')).toBe('https://x.example/a.jpg');
      expect($('table.prod-spec tr')).toHaveLength(2);
      expect($('table.prod-spec tr:nth-child(2) td').text()).toBe('Good Smile');
      expect($('p:not(.b)')).toHaveLength(2);
    });

    it('builds the tree as before: misnesting, nested formatting, foster parenting', () => {
      expect($('body > i').text()).toBe('3');
      expect($('b > i').text()).toBe('2');
      expect($('p b b b b').text()).toBe('deep');
      expect($.html()).toMatch(/stray<table>/);
    });

    it('serialises as before', () => {
      const html = $.html();
      expect(html.startsWith('<!DOCTYPE html><html><head><title>T &amp; t</title>')).toBe(true);
      expect(html).toContain('<template><li>t</li></template>');
      expect(html).toContain('<br><img src="i.png">');
    });

    it('the streaming parser joins a surrogate pair split across two chunks', async () => {
      const text = await new Promise<string>((resolve, reject) => {
        const w = stringStream({}, (err, doc) => (err ? reject(err) : resolve(doc('p').text())));
        w.write('<p>a\uD83D');
        w.write('\uDE00b</p>');
        w.end();
      });
      expect(text).toBe('a😀b');
    });
  });
});
