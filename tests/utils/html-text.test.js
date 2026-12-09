import assert from 'node:assert';
import { describe, it } from 'node:test';

import { attributes, decodeEntities, htmlText } from '../../utils/html-text.js';

describe('htmlText', () => {
  it('keeps what a person sees, with headings, paragraphs, lists, tables and code', () => {
    const page = `<!doctype html><html><head><title>Deploy &amp; run</title><meta charset=utf-8>
      <style>p { color: red }</style><script>if (a < b) alert("x")</script></head>
      <body><h1>Deploy guide</h1><p>Run <code>npm ci</code> first.<p>Then &#x2014; restart.</p>
      <ul><li>one<li>two</ul><table><tr><th>Host<th>Role<tr><td>a<td>b</table>
      <pre>  build:\n    - step</pre>tail &lt;3 <!-- a comment --> 5 < 6</body></html>`;
    const { title, text } = htmlText(page);
    assert.strictEqual(title, 'Deploy & run');
    assert.strictEqual(
      text,
      '# Deploy guide\nRun npm ci first.\nThen — restart.\n- one\n- two\nHost | Role\na | b\n  build:\n    - step\ntail <3 5 < 6',
    );
  });

  it('leaves out text hidden from people', () => {
    const hidden = [
      '<div hidden>H1</div>',
      '<span aria-hidden="true">H2</span>',
      '<div style="display: none">H3</div>',
      '<div style="visibility:hidden">H4</div>',
      '<span style="font-size:0px">H5</span>',
      '<p style="opacity: 0">H6</p>',
      '<noscript>H7</noscript>',
      '<template><p>H8</p></template>',
      '<svg><text>H9</text></svg>',
      '<iframe>H10</iframe>',
      '<textarea hidden>H11</textarea>',
      '<p hidden>H12<p>shown',
      '<div hidden><div>H13</div><div>H14</div></div>',
      '<select><option>H15</select>',
    ].join('');
    assert.strictEqual(htmlText(`<body>${hidden}<p>end</p></body>`).text, 'shown\nend');
  });

  it('reads where a browser reads, when end tags are left out', () => {
    assert.deepStrictEqual(htmlText('<html><head><title>T</title><body><p>Body</p></body></html>'), {
      title: 'T',
      text: 'Body',
    });
    assert.strictEqual(htmlText('<head><meta charset=utf-8><p>No body tag').text, 'No body tag');
    assert.strictEqual(htmlText('<ul><li hidden>H<li>shown</ul><p>after</p>').text, '- shown\nafter');
    assert.strictEqual(htmlText('<ul><li hidden>H<ul><li>H2</ul>H3<li>shown</ul>').text, '- shown');
    assert.strictEqual(htmlText('<table><tr><td hidden>H<td>shown</table>after').text, 'shown\nafter');
    assert.strictEqual(htmlText('<div><p hidden>H</div>after').text, 'after');
  });

  it('finds hidden elements however their attributes are written', () => {
    const hidden = [
      '<div title="x>" hidden>H1</div>',
      '<div style="display&#58;none">H2</div>',
      '<div style="display:/**/none">H3</div>',
      '<div style="disp\\61 y:none">H4</div>',
      'a</ H5>b',
      '<a onclick="a>b" hidden>H6</a>',
    ].join('');
    assert.strictEqual(htmlText(hidden).text, 'ab');
    assert.strictEqual(htmlText("<p>it's <b class=it's>fine</b></p>").text, "it's fine");
  });

  it('keeps text whose style only looks like hiding', () => {
    const page =
      '<div style="min-width:0; line-height:0">a</div><div class="hidden md:block">b</div><p title="hidden">c</p>';
    assert.strictEqual(htmlText(page).text, 'a\nb\nc');
  });

  it('takes time linear in the page, and refuses a page made of tags that never end', () => {
    const start = Date.now();
    for (const bad of ['<'.repeat(1e6), '<div hidden>'.repeat(1e5), '<!--'.repeat(3e5), '</ '.repeat(3e5)]) {
      htmlText(bad);
    }
    for (const bad of ['<a '.repeat(4e5), '<a x="'.repeat(2e5)]) {
      assert.throws(() => htmlText(bad), /too broken to read safely/);
    }
    assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
  });
});

describe('attributes / decodeEntities', () => {
  it('reads attributes quoted, unquoted and bare, the first of a name winning', () => {
    const attrs = attributes(' class="a b" data-x=1 hidden STYLE=\'display:none\' class="c" /');
    assert.deepStrictEqual(
      [...attrs],
      [
        ['class', 'a b'],
        ['data-x', '1'],
        ['hidden', ''],
        ['style', 'display:none'],
      ],
    );
  });

  it('decodes named and numeric references and leaves unknown ones', () => {
    assert.strictEqual(decodeEntities('&lt;b&gt; &#65;&#x42; &unknown; &#0; &#xD800;'), '<b> AB &unknown; � �');
  });
});
