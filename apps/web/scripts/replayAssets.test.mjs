// Offline check of how a recording's asset URLs are pointed at the copies
// saved with it: every place rrweb keeps a URL, and nothing else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assetLookup,
  rewriteCssUrls,
  rewriteReplayAssets,
  rewriteSrcset,
  stylesheetsToInline,
} from '../src/utils/replayAssets.ts';

const T = 'http://192.168.111.114:38445';
const sha = (letter) => letter.repeat(64);
const manifest = [
  {
    url: `${T}/assets/logo.png`,
    sha256: sha('a'),
    mediaType: 'image/png',
    bytes: 1,
  },
  {
    url: `${T}/assets/logo@2x.png`,
    sha256: sha('b'),
    mediaType: 'image/png',
    bytes: 1,
  },
  {
    url: `${T}/assets/iconfont.woff2?t=1785404129826`,
    sha256: sha('c'),
    mediaType: 'font/woff2',
    bytes: 1,
  },
  {
    url: `${T}/assets/bg.png`,
    sha256: sha('d'),
    mediaType: 'image/png',
    bytes: 1,
  },
  {
    url: `${T}/assets/late.css`,
    sha256: sha('e'),
    mediaType: 'text/css',
    bytes: 1,
  },
  {
    url: `${T}/assets/sprite.svg`,
    sha256: sha('f'),
    mediaType: 'image/svg+xml',
    bytes: 1,
  },
  {
    url: `${T}/assets/%E4%B8%AD.png`,
    sha256: sha('0'),
    mediaType: 'image/png',
    bytes: 1,
  },
];
const saved = (letter) =>
  `http://localqa.test/api/v1/projects/p/replay-assets/${sha(letter)}`;
const lookup = assetLookup(
  manifest,
  (entry) =>
    `http://localqa.test/api/v1/projects/p/replay-assets/${entry.sha256}`,
);

test('lookup: exact, normalized, fragment kept, unknown and data URLs untouched', () => {
  assert.equal(lookup(`${T}/assets/logo.png`), saved('a'));
  assert.equal(
    lookup(`${T}/assets/sprite.svg#icon-home`),
    `${saved('f')}#icon-home`,
  );
  // rrweb joins CSS paths itself; the request URL was percent-encoded.
  assert.equal(lookup(`${T}/assets/中.png`), saved('0'));
  assert.equal(lookup(`${T}/assets/unknown.png`), null);
  assert.equal(lookup('data:image/png;base64,AAAA'), null);
});

test('css: url() forms, relative to a stylesheet base, others untouched', () => {
  assert.equal(
    rewriteCssUrls(
      `@font-face{src:url(${T}/assets/iconfont.woff2?t=1785404129826) format("woff2")}`,
      lookup,
    ),
    `@font-face{src:url("${saved('c')}") format("woff2")}`,
  );
  assert.equal(
    rewriteCssUrls(
      `a{background:url('./bg.png')}`,
      lookup,
      `${T}/assets/late.css`,
    ),
    `a{background:url("${saved('d')}")}`,
  );
  const untouched = `a{background:url(data:image/png;base64,AA)} b{background:url(${T}/x.png)}`;
  assert.equal(rewriteCssUrls(untouched, lookup), untouched);
});

test('srcset: each candidate URL, descriptors kept', () => {
  assert.equal(
    rewriteSrcset(
      `${T}/assets/logo.png 1x, ${T}/assets/logo@2x.png 2x`,
      lookup,
    ),
    `${saved('a')} 1x, ${saved('b')} 2x`,
  );
});

test('events: snapshot, mutations, style rules; unsaved stylesheet inlined', () => {
  const events = [
    {
      type: 2,
      timestamp: 1,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: 'html',
              attributes: {},
              childNodes: [
                {
                  type: 2,
                  id: 3,
                  tagName: 'link',
                  attributes: { rel: 'icon', href: `${T}/assets/logo.png` },
                  childNodes: [],
                },
                {
                  type: 2,
                  id: 4,
                  tagName: 'link',
                  attributes: {
                    rel: 'stylesheet',
                    href: `${T}/assets/app.css`,
                    _cssText: `.i{font-family:x}@font-face{src:url(${T}/assets/iconfont.woff2?t=1785404129826)}`,
                  },
                  childNodes: [],
                },
                {
                  type: 2,
                  id: 5,
                  tagName: 'link',
                  attributes: {
                    rel: 'stylesheet',
                    href: `${T}/assets/late.css`,
                  },
                  childNodes: [],
                },
                {
                  type: 2,
                  id: 6,
                  tagName: 'style',
                  attributes: {},
                  childNodes: [
                    {
                      type: 3,
                      id: 7,
                      textContent: `body{background:url(${T}/assets/bg.png)}`,
                      isStyle: true,
                    },
                  ],
                },
                {
                  type: 2,
                  id: 8,
                  tagName: 'img',
                  attributes: {
                    src: `${T}/assets/logo.png`,
                    srcset: `${T}/assets/logo@2x.png 2x`,
                    style: `background-image:url(${T}/assets/bg.png)`,
                    alt: `${T}/assets/logo.png`,
                  },
                  childNodes: [],
                },
                {
                  type: 3,
                  id: 9,
                  textContent: `see url(${T}/assets/bg.png)`,
                },
              ],
            },
          ],
        },
      },
    },
    {
      type: 3,
      timestamp: 2,
      data: {
        source: 0,
        adds: [
          {
            parentId: 2,
            node: {
              type: 2,
              id: 20,
              tagName: 'svg',
              attributes: {},
              childNodes: [
                {
                  type: 2,
                  id: 21,
                  tagName: 'use',
                  attributes: { 'xlink:href': `${T}/assets/sprite.svg#home` },
                  childNodes: [],
                },
              ],
            },
          },
        ],
        attributes: [
          { id: 8, attributes: { src: `${T}/assets/logo@2x.png` } },
          {
            id: 8,
            attributes: {
              style: { 'background-image': `url(${T}/assets/bg.png)` },
            },
          },
        ],
        texts: [
          { id: 7, value: `p{background:url(${T}/assets/bg.png)}` },
          { id: 9, value: `still url(${T}/assets/bg.png)` },
        ],
        removes: [],
      },
    },
    {
      type: 3,
      timestamp: 3,
      data: {
        source: 8,
        id: 6,
        adds: [{ rule: `q{background:url(${T}/assets/bg.png)}`, index: 0 }],
      },
    },
    {
      type: 3,
      timestamp: 4,
      data: {
        source: 13,
        id: 6,
        index: [0],
        set: { property: 'background', value: `url(${T}/assets/bg.png)` },
      },
    },
  ];

  assert.deepEqual(stylesheetsToInline(events, lookup), [
    `${T}/assets/late.css`,
  ]);
  const stats = rewriteReplayAssets(
    events,
    lookup,
    new Map([[`${T}/assets/late.css`, `.late{background:url(bg.png)}`]]),
  );
  const html = events[0].data.node.childNodes[0].childNodes;
  assert.equal(html[0].attributes.href, saved('a'), 'favicon');
  assert.equal(
    html[1].attributes._cssText,
    `.i{font-family:x}@font-face{src:url("${saved('c')}")}`,
    'inlined stylesheet text',
  );
  assert.equal(
    html[1].attributes.href,
    `${T}/assets/app.css`,
    'stylesheet href kept',
  );
  assert.equal(
    html[2].attributes._cssText,
    `.late{background:url("${saved('d')}")}`,
    'a stylesheet rrweb could not inline uses the saved text',
  );
  assert.equal(
    html[3].childNodes[0].textContent,
    `body{background:url("${saved('d')}")}`,
  );
  assert.equal(html[4].attributes.src, saved('a'));
  assert.equal(html[4].attributes.srcset, `${saved('b')} 2x`);
  assert.equal(
    html[4].attributes.style,
    `background-image:url("${saved('d')}")`,
  );
  assert.equal(
    html[4].attributes.alt,
    `${T}/assets/logo.png`,
    'not a URL attribute',
  );
  assert.equal(
    html[5].textContent,
    `see url(${T}/assets/bg.png)`,
    'page text untouched',
  );

  const mutation = events[1].data;
  assert.equal(
    mutation.adds[0].node.childNodes[0].attributes['xlink:href'],
    `${saved('f')}#home`,
  );
  assert.equal(mutation.attributes[0].attributes.src, saved('b'));
  assert.equal(
    mutation.attributes[1].attributes.style['background-image'],
    `url("${saved('d')}")`,
  );
  assert.equal(mutation.texts[0].value, `p{background:url("${saved('d')}")}`);
  assert.equal(mutation.texts[1].value, `still url(${T}/assets/bg.png)`);
  assert.equal(
    events[2].data.adds[0].rule,
    `q{background:url("${saved('d')}")}`,
  );
  assert.equal(events[3].data.set.value, `url("${saved('d')}")`);
  assert.equal(stats.inlined, 1);
  assert.ok(stats.rewritten >= 12);
});
