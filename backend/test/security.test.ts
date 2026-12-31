/**
 * Security regression tests — the fixes from the 2026-11-03 audit.
 *
 *  - announcement rich text: allow-list sanitizer that cannot be talked into
 *    emitting a tag or attribute it did not build (stored XSS);
 *  - CSV exports: spreadsheet formula injection (CSV injection);
 *  - password policy: one rule for every account-creating path;
 *  - uploads: declared type must match the file's actual bytes;
 *  - JWT secret: no known fallback outside development.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/security.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

(async () => {
  const { sanitizeHtml, htmlToText } = require('../src/announcements/sanitize-html');
  /** the attachment id the fixtures point at — a body may show only its own ids */
  const IMG_ID = '3f7c2b1a-1111-4222-8333-444455556666';
  const MANUAL = { images: true, fonts: true, colors: true, fontSizes: true, attachmentIds: [IMG_ID] } as const;
  const { csvCell, csvRow } = require('../src/util/csv');
  const { assertStrongPassword, PASSWORD_MIN_LENGTH } = require('../src/util/password-policy');
  const { sniffImageType, declaredTypeMatchesBytes } = require('../src/util/image-sniff');
  const { jwtSecret } = require('../src/util/jwt-secret');

  await test('sanitizer keeps the editor subset (bold, headings, lists, safe links)', () => {
    const out = sanitizeHtml(
      '<p><b>Loud</b> <i>and</i> <u>clear</u></p><h2>Title</h2><ul><li>one</li></ul>' +
      '<a href="https://example.com/x?a=1">link</a>',
    );
    assert.ok(out.includes('<b>Loud</b>'));
    assert.ok(out.includes('<h2>Title</h2>'));
    assert.ok(out.includes('<li>one</li>'));
    assert.ok(out.includes('href="https://example.com/x?a=1"'));
    assert.ok(out.includes('rel="noopener noreferrer"'), 'links open without a window handle');
  });

  await test('sanitizer drops script/style/iframe blocks with their content', () => {
    const out = sanitizeHtml('<p>ok</p><script>alert(1)</script><style>p{}</style><iframe src="//x"></iframe>');
    assert.strictEqual(out, '<p>ok</p>');
    assert.ok(!htmlToText('<p>a</p><script>alert(1)</script>').includes('alert'));
  });

  await test('sanitizer closes the slash-separated tag bypass (<img/onerror=…>)', () => {
    const out = sanitizeHtml('<img/onerror=alert(1) src=x><p>safe</p>');
    assert.ok(!/onerror/i.test(out), `attribute survived: ${out}`);
    assert.ok(!/<img/i.test(out), `tag survived: ${out}`);
    assert.ok(out.includes('<p>safe</p>'));
  });

  await test('sanitizer never emits javascript:/data: links', () => {
    for (const payload of [
      '<a href="javascript:alert(1)">x</a>',
      '<a/href="javascript:alert(1)">x</a>',
      '<a href=javascript:alert(1)>x</a>',
      '<a href="JaVaScRiPt:alert(1)">x</a>',
      '<a href="data:text/html,<script>alert(1)</script>">x</a>',
      '<a href="//evil.example">x</a>',
    ]) {
      const out = sanitizeHtml(payload);
      assert.ok(!/javascript:|data:|href="\/\//i.test(out), `payload survived: ${payload} → ${out}`);
    }
  });

  await test('sanitizer strips event handlers and unknown tags', () => {
    const out = sanitizeHtml('<p onclick="alert(1)" style="color:red">text</p><svg onload=alert(1)></svg><marquee>x</marquee>');
    assert.ok(!/onclick|onload|style=/i.test(out), `handler survived: ${out}`);
    assert.ok(!/<svg|<marquee/i.test(out));
    assert.ok(out.includes('<p>text</p>'));
  });

  await test('sanitizer keeps alignment (justify/center) but rebuilds the style', () => {
    const out = sanitizeHtml(
      '<p style="text-align: justify">j</p><p align="center">c</p><p style="text-align:right">r</p>' +
        '<p style="color:red; text-align: justify; position:fixed">dirty</p>' +
        '<p style="text-align: url(javascript:alert(1))">evil</p>',
    );
    assert.ok(out.includes('<p style="text-align: justify">j</p>'), `justify lost: ${out}`);
    assert.ok(out.includes('<p style="text-align: center">c</p>'), `center lost: ${out}`);
    assert.ok(out.includes('<p style="text-align: right">r</p>'), `right lost: ${out}`);
    assert.ok(!/color:|position:|javascript:/i.test(out), `raw CSS survived: ${out}`);
  });

  await test('sanitizer keeps alignment inside table cells (td/th)', () => {
    const out = sanitizeHtml(
      '<table><tbody><tr><th style="text-align: center">H</th><td style="text-align: right">C</td></tr></tbody></table>',
      { ...MANUAL, tables: true },
    );
    assert.ok(out.includes('<th style="text-align: center">H</th>'), `th alignment lost: ${out}`);
    assert.ok(out.includes('<td style="text-align: right">C</td>'), `td alignment lost: ${out}`);
  });

  await test('sanitizer keeps a manual figure (float + caption) only with images', () => {
    const body =
      '<figure style="float: left"><img src="/api/attachments/3f7c2b1a-1111-4222-8333-444455556666/download" alt="x" />' +
      '<figcaption>Dance steps</figcaption></figure><p>after</p>';
    const manual = sanitizeHtml(body, MANUAL);
    assert.ok(manual.includes('<figure style="float: left">'), `float lost: ${manual}`);
    assert.ok(manual.includes('<figcaption>Dance steps</figcaption>'), `caption lost: ${manual}`);
    const plain = sanitizeHtml(body);
    assert.ok(!/float:|<img/i.test(plain), `announcement gained a floated image: ${plain}`);
    assert.ok(plain.includes('<figcaption>Dance steps</figcaption>'), 'the caption text itself is harmless');
  });

  await test('sanitizer keeps a manual figure width (a number 10-100%) and nothing else', () => {
    const src = '/api/attachments/3f7c2b1a-1111-4222-8333-444455556666/download';
    const good = sanitizeHtml(`<p><img src="${src}" alt="x" width="60%" /></p>`, MANUAL);
    assert.ok(good.includes('width="60%"'), `width lost: ${good}`);
    for (const bad of ['width="5%"', 'width="500%"', 'width="40%;position:fixed"', 'onerror="x" width="40%"']) {
      const out = sanitizeHtml(`<p><img src="${src}" alt="x" ${bad} /></p>`, MANUAL);
      assert.ok(!/onerror|position/i.test(out), `payload survived: ${bad} -> ${out}`);
    }
    assert.ok(!sanitizeHtml(`<img src="${src}" width="60%" />`).includes('width='), 'announcements never carry a width');
  });

  await test('sanitizer keeps a clear: both restart marker in a manual only', () => {
    const body = '<p style="clear: both"><br></p><p>next</p>';
    const manual = sanitizeHtml(body, MANUAL);
    assert.ok(manual.includes('<p style="clear: both">'), `clear lost: ${manual}`);
    const plain = sanitizeHtml(body);
    assert.ok(!/clear\s*:/i.test(plain), `announcement gained clear: ${plain}`);
    const dirty = sanitizeHtml('<p style="clear: both; position:fixed; color:red">x</p>', MANUAL);
    assert.ok(!/position:|color:/i.test(dirty), `raw CSS survived: ${dirty}`);
    assert.ok(!/clear\s*:/i.test(sanitizeHtml('<h2 style="clear: both">H</h2>', MANUAL)), 'headings never clear');
  });

  await test('sanitizer keeps a manual font (3 fixed options) only with images', () => {
    for (const [stack, emitted] of [
      [`font-family: 'Noto Sans Myanmar', sans-serif`, `'Noto Sans Myanmar'`],
      [`font-family: 'Padauk', serif`, `'Padauk'`],
      [`font-family: 'Myanmar Text'`, `'Myanmar Text'`],
    ]) {
      const out = sanitizeHtml(`<p style="${stack}">t</p>`, MANUAL);
      assert.ok(out.includes(`font-family: ${emitted}`), `font lost: ${out}`);
      assert.ok(!/sans-serif|serif/i.test(out.replace(`font-family: ${emitted}`, '')), `raw stack leaked: ${out}`);
      assert.ok(sanitizeHtml(`<p style="${stack}">t</p>`).includes('<p>t</p>'), 'announcements never carry a font');
    }
    for (const bad of ['<p style="font-family: Arial">x</p>', '<p style="font-family: url(javascript:alert(1))">x</p>', '<figure style="font-family: Padauk">x</figure>', '<figcaption style="font-family: Padauk">x</figcaption>']) {
      const out = sanitizeHtml(bad, MANUAL);
      assert.ok(!/font-family|Arial|javascript:/i.test(out), `bad font survived: ${bad} -> ${out}`);
    }
    const both = sanitizeHtml('<p style="text-align: justify; font-family: Padauk">t</p>', MANUAL);
    // font sizes: only the fixed list survives, rebuilt; anything else goes
    for (const px of ['8px', '9px', '10px', '11px', '12px', '14px', '16px', '18px', '20px', '22px', '24px', '26px', '28px', '36px', '48px', '72px']) {
      const out = sanitizeHtml(`<p style="font-size: ${px}">x</p>`, MANUAL);
      assert.ok(out.includes(`font-size: ${px}`), `size lost: ${px} -> ${out}`);
      const span = sanitizeHtml(`<span style="font-size: ${px}">x</span>`, MANUAL);
      assert.ok(span.includes(`font-size: ${px}`), `span size lost: ${px} -> ${span}`);
    }
    for (const bad of ['<p style="font-size: 13px">x</p>', '<p style="font-size: 32px">x</p>', '<p style="font-size: 999px">x</p>', '<p style="font-size: 2em">x</p>', '<p style="font-size: expression(alert(1))">x</p>', '<p style="font-size: 16px; position: fixed">x</p>']) {
      const out = sanitizeHtml(bad, MANUAL);
      assert.ok(!/expression|position/.test(out), `bad size leaked: ${bad} -> ${out}`);
    }
    assert.ok(!sanitizeHtml('<p style="font-size: 13px">x</p>', MANUAL).includes('font-size'), 'off-list size kept');
    assert.ok(!sanitizeHtml('<p style="font-size: 20px">x</p>', { images: true }).includes('font-size'), 'size kept without fontSizes on');
    assert.ok(!sanitizeHtml('<figure style="font-size: 20px">x</figure>', MANUAL).includes('font-size'), 'size kept on figure');
    assert.ok(both.includes('text-align: justify') && both.includes("font-family: 'Padauk'"), `both lost: ${both}`);
  });

  await test('sanitizer moves stray text out of a figure to sit beside it', () => {
    const src = '/api/attachments/3f7c2b1a-1111-4222-8333-444455556666/download';
    const body = `<figure style="float: left"><img src="${src}" alt="QR" width="30%" />side note<figcaption>cap</figcaption></figure>`;
    const out = sanitizeHtml(body, MANUAL);
    assert.ok(out.includes('</figure><p>side note</p>'), `stray not moved: ${out}`);
    assert.ok(!/<img[^>]*>side/.test(out), `text still inside figure: ${out}`);
    assert.ok(out.includes('<figcaption>cap</figcaption>'), `caption lost: ${out}`);
  });

  await test('sanitizer rescues blocks trapped inside a figure caption', () => {
    const src = '/api/attachments/3f7c2b1a-1111-4222-8333-444455556666/download';
    const body =
      `<figure style="float: left"><img src="${src}" alt="QR" width="35%" />` +
      `<figcaption>QR.png</figcaption><h3>Heading text</h3>` +
      `<figcaption style="text-align: justify"><span>Body paragraph text.</span></figcaption>` +
      `<figcaption><br></figcaption></figure><p></p><ol><li>step</li></ol>`;
    const out = sanitizeHtml(body, MANUAL);
    assert.ok(out.includes('<figcaption>QR.png</figcaption>'), `caption lost: ${out}`);
    assert.strictEqual((out.match(/<figcaption/g) || []).length, 1, `extra captions kept: ${out}`);
    assert.strictEqual((out.match(/<\/figure>/g) || []).length, 1, `figure broken: ${out}`);
    assert.ok(out.indexOf('<h3>Heading text</h3>') > out.indexOf('</figure>'), `heading still inside figure: ${out}`);
    assert.ok(out.includes('<p><span>Body paragraph text.</span>'), `paragraph not rescued as <p>: ${out}`);
    assert.ok(out.includes('<ol><li>step</li></ol>'), `following list lost: ${out}`);
  });

  await test('sanitizer keeps a manual font color (fixed palette) only with images', () => {
    const span = sanitizeHtml('<p><span style="color: #DC2626">red text</span></p>', MANUAL);
    assert.ok(span.includes('color: #dc2626'), `palette color lost: ${span}`);
    const block = sanitizeHtml('<p style="color: #2563eb">blue</p>', MANUAL);
    assert.ok(block.includes('color: #2563eb'), `block color lost: ${block}`);
    const bad = sanitizeHtml('<p><span style="color: #123456">off-palette</span></p>', MANUAL);
    assert.ok(!/color:/i.test(bad), `off-palette color survived: ${bad}`);
    const evil = sanitizeHtml('<p><span style="color: url(javascript:alert(1))">x</span></p>', MANUAL);
    assert.ok(!/javascript:|url\(/i.test(evil), `evil color survived: ${evil}`);
    const ann = sanitizeHtml('<p><span style="color: #dc2626">x</span></p>');
    assert.ok(!/color:/i.test(ann), `announcements must never carry a color: ${ann}`);
    const fig = sanitizeHtml('<figure style="color: #dc2626"><figcaption style="color: #dc2626">cap</figcaption></figure>', MANUAL);
    assert.ok(!/color:/i.test(fig), `figure/caption must not carry a color: ${fig}`);
  });

  await test('sanitizer keeps highlight (fixed palette) only on manual', () => {
    const ok = sanitizeHtml('<p><span style="background-color: #fef08a">hi</span></p>', MANUAL);
    assert.ok(ok.includes('background-color: #fef08a'), `highlight lost: ${ok}`);
    const both = sanitizeHtml('<p><span style="color: #dc2626; background-color: #fef08a">x</span></p>', MANUAL);
    assert.ok(both.includes('color: #dc2626') && both.includes('background-color: #fef08a'), `color+highlight lost: ${both}`);
    const bad = sanitizeHtml('<p><span style="background-color: #123456">x</span></p>', MANUAL);
    assert.ok(!/background-color/i.test(bad), `off-palette highlight survived: ${bad}`);
    const ann = sanitizeHtml('<p><span style="background-color: #fef08a">x</span></p>');
    assert.ok(!/background-color/i.test(ann), `announcements must never carry highlight: ${ann}`);
  });

  await test('sanitizer keeps Word-style wrap: beside-text stays in a floated figure', () => {
    const src = '/api/attachments/3f7c2b1a-1111-4222-8333-444455556666/download';
    const body = `<figure style="float: left"><img src="${src}" alt="QR" width="35%" /><figcaption>QR.png</figcaption><p>Beside text wraps the picture.</p></figure>`;
    const out = sanitizeHtml(body, MANUAL);
    assert.ok(out.includes('<figure style="float: left">'), `float lost: ${out}`);
    assert.ok(out.indexOf('Beside text') < out.indexOf('</figure>'), `beside text moved out (wrap broken): ${out}`);
    const below = sanitizeHtml(`<figure style="float: left"><img src="${src}" alt="QR" width="35%" /><figcaption>QR.png</figcaption></figure><p style="clear: both">Below text.</p>`, MANUAL);
    assert.ok(below.includes('<p style="clear: both">Below text.</p>'), `below marker lost: ${below}`);
  });

  await test('sanitizer escapes a stray "<" instead of passing it to the browser', () => {
    const out = sanitizeHtml('a < b and 1<2 <not a tag');
    assert.ok(!out.includes('< b'));
    assert.ok(out.includes('&lt; b'));
  });

  await test('sanitizer survives the classic nested/entity tricks', () => {
    const out = sanitizeHtml('<scr<script>ipt>alert(1)</scr</script>ipt>');
    assert.ok(!/<script/i.test(out), `script tag survived: ${out}`);
    const entity = sanitizeHtml('&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.ok(!/<script/i.test(entity), 'entities must not decode into tags');
  });

  await test('CSV: formula cells are neutralised, real numbers stay numbers', () => {
    assert.strictEqual(csvCell('=HYPERLINK("http://evil","open")'), `"'=HYPERLINK(""http://evil"",""open"")"`);
    assert.strictEqual(csvCell('+1'), `'+1`);
    assert.strictEqual(csvCell('@SUM(A1)'), `'@SUM(A1)`);
    assert.strictEqual(csvCell('-1+cmd|calc'), `'-1+cmd|calc`);
    assert.strictEqual(csvCell(-1250.5), '-1250.5', 'a plain number must not gain a quote');
    assert.strictEqual(csvCell('a,b'), '"a,b"');
    assert.strictEqual(csvCell('say "hi"'), '"say ""hi"""');
    assert.strictEqual(csvRow(['ok', '=1+1']), `ok,'=1+1`);
  });

  await test('password policy: length + letter + digit, one rule everywhere', () => {
    const strong = 'ChangeMe#2026';
    assert.strictEqual(strong.length >= PASSWORD_MIN_LENGTH, true);
    assert.doesNotThrow(() => assertStrongPassword(strong));
    for (const weak of ['short1', 'alllettersno', '1234567890', '', 'Aa1'.padEnd(PASSWORD_MIN_LENGTH - 1, 'x'), ' padded1pass ']) {
      assert.throws(() => assertStrongPassword(weak), `accepted weak password: ${JSON.stringify(weak)}`);
    }
  });

  await test('uploads: declared type must match the bytes', () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32),
    ]);
    assert.strictEqual(sniffImageType(png)?.mime, 'image/png');
    assert.strictEqual(declaredTypeMatchesBytes('image/png', png), true);
    assert.strictEqual(declaredTypeMatchesBytes('image/jpeg', png), false, 'PNG claimed as JPEG');
    assert.strictEqual(declaredTypeMatchesBytes('image/png', Buffer.from('<html><script>alert(1)</script>')), false);
    assert.strictEqual(declaredTypeMatchesBytes('application/pdf', Buffer.from('%PDF-1.7\n...')), true);
    assert.strictEqual(declaredTypeMatchesBytes('application/pdf', Buffer.from('not a pdf at all')), false);
    // a .docx/.xlsx is a zip container, which is why those types are allowed on a zip signature
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    assert.strictEqual(declaredTypeMatchesBytes('application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip), true);
    assert.strictEqual(declaredTypeMatchesBytes('text/plain', Buffer.from('hello\nworld')), true);
    assert.strictEqual(declaredTypeMatchesBytes('text/plain', Buffer.from([0x00, 0x01, 0x02, 0x03])), false);
  });

  await test('sanitizer escapes only a bare & — an existing entity survives every round-trip', () => {
    assert.strictEqual(sanitizeHtml('<p>&nbsp;</p>'), '<p>&nbsp;</p>');
    assert.strictEqual(sanitizeHtml('<p>Q&amp;A</p>'), '<p>Q&amp;A</p>');
    assert.strictEqual(sanitizeHtml('<p>&lt;tag&gt;</p>'), '<p>&lt;tag&gt;</p>');
    assert.strictEqual(sanitizeHtml('<p>a & b</p>'), '<p>a &amp; b</p>');
    assert.strictEqual(sanitizeHtml('<p>&#39;quoted&#39;</p>'), '<p>&#39;quoted&#39;</p>');
    // three saves must not grow the entity layer
    let round = '<p>Q&amp;A&nbsp;now</p>';
    for (let i = 0; i < 3; i++) round = sanitizeHtml(round);
    assert.strictEqual(round, '<p>Q&amp;A&nbsp;now</p>', `entity grew: ${round}`);
  });

  await test('sanitizer keeps an announcement picture only when it belongs to that notice', () => {
    const own = `/api/attachments/${IMG_ID}/download`;
    const other = '/api/attachments/00000000-0000-4000-8000-000000000000/download';
    assert.ok(sanitizeHtml(`<img src="${own}" alt="x" />`, MANUAL).includes('<img'), 'own picture dropped');
    assert.strictEqual(sanitizeHtml(`<img src="${other}" alt="x" />`, MANUAL), '', 'foreign picture kept');
    // remote and data urls never survive, even with images on
    for (const src of ['https://evil.example/x.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)']) {
      assert.strictEqual(sanitizeHtml(`<img src="${src}" alt="x" />`, MANUAL), '', `src kept: ${src}`);
    }
  });

  await test('sanitizer keeps any integer 10-100 width and a bounded image height', () => {
    const src = `/api/attachments/${IMG_ID}/download`;
    for (const good of ['45%', '33%', '31%']) {
      assert.ok(sanitizeHtml(`<img src="${src}" width="${good}" />`, MANUAL).includes(`width="${good}"`), `width lost: ${good}`);
    }
    for (const bad of ['9%', '101%', '0%', '45.5%']) {
      assert.ok(!sanitizeHtml(`<img src="${src}" width="${bad}" />`, MANUAL).includes('width='), `width kept: ${bad}`);
    }
    const tall = sanitizeHtml(`<figure><img src="${src}" alt="x" width="33%" style="height: 160px; object-fit: cover" /></figure>`, MANUAL);
    assert.ok(tall.includes('width="33%"') && tall.includes('style="height: 160px; object-fit: cover"'), `image height lost: ${tall}`);
    for (const bad of ['height: 20px', 'height: 1500px', 'height: 160px; position: fixed']) {
      const out = sanitizeHtml(`<img src="${src}" alt="x" style="${bad}" />`, MANUAL);
      assert.ok(!/position/i.test(out), `height payload survived: ${bad} -> ${out}`);
      assert.ok(!/height:\s*(20|1500)px/.test(out), `bad height kept: ${bad} -> ${out}`);
    }
  });

  await test('sanitizer keeps the exact CSS strings the reader matches', () => {
    const src = `/api/attachments/${IMG_ID}/download`;
    for (const side of ['left', 'right']) {
      const out = sanitizeHtml(`<figure style="float: ${side}"><img src="${src}" alt="x" /></figure>`, MANUAL);
      assert.ok(out.includes(`style="float: ${side}"`), `float: ${side} changed: ${out}`);
    }
    const clear = sanitizeHtml('<p style="clear: both">x</p>', MANUAL);
    assert.ok(clear.includes('style="clear: both"'), `clear changed: ${clear}`);
    // announcements get the same float once pictures are on — that is the feature
    const ann = sanitizeHtml(`<figure style="float: left"><img src="${src}" alt="x" /></figure>`, { images: true, attachmentIds: [IMG_ID] });
    assert.ok(ann.includes('style="float: left"'), `announcement float lost: ${ann}`);
    // a floated figure's width is kept too (step-5 percents only, rebuilt):
    // the reader CSS sizes the FIGURE from <img width>, so dropping the
    // figure width left a floated picture at its natural tiny size after save
    const annW = sanitizeHtml(`<figure style="float: left; width: 45%"><img src="${src}" alt="x" width="45%" /></figure>`, { images: true, attachmentIds: [IMG_ID] });
    assert.ok(annW.includes('<figure style="float: left; width: 45%">'), `announcement figure width lost: ${annW}`);
    const manW = sanitizeHtml(`<figure style="float: right; width: 35%"><img src="${src}" alt="x" width="35%" /></figure>`, MANUAL);
    assert.ok(manW.includes('<figure style="float: right; width: 35%">'), `manual figure width lost: ${manW}`);
    const fracW = sanitizeHtml(`<figure style="float: left; width: 42%"><img src="${src}" alt="x" width="42%" /></figure>`, MANUAL);
    assert.ok(fracW.includes('<figure style="float: left; width: 42%">') && fracW.includes('width="42%"'), `1% figure width lost: ${fracW}`);
    for (const bad of ['width: 9%', 'width: 200%', 'width: 42.5%', 'width: 45%;position:fixed']) {
      const out = sanitizeHtml(`<figure style="float: left; ${bad}"><img src="${src}" alt="x" /></figure>`, { images: true, attachmentIds: [IMG_ID] });
      assert.ok(!/position/i.test(out), `figure width payload survived: ${bad} -> ${out}`);
      assert.ok(!/width:\s*9%|width:\s*200%|width:\s*42\.5%/.test(out), `bad figure width kept: ${bad} -> ${out}`);
    }
    // centered (non-float) figure width is kept too: safeStyle rebuilds it for every figure.
    // Note: in the reader the centered box is sized by the <img width> rules
    // below (fit-content wins over the inline style), so the saved figure
    // width is belt-and-braces there — this check only pins that the
    // sanitizer does not drop it.
    const ctr = sanitizeHtml(`<figure style="width: 60%"><img src="${src}" alt="x" width="60%" /></figure>`, { images: true, attachmentIds: [IMG_ID] });
    assert.ok(ctr.includes('<figure style="width: 60%">'), `centered figure width lost: ${ctr}`);
    // with pictures off, no float and no clear can appear at all
    const bare = sanitizeHtml(`<figure style="float: left"><img src="${src}" alt="x" /></figure><p style="clear: both">x</p>`);
    assert.ok(!/float|clear\s*:/i.test(bare), `float without pictures: ${bare}`);
  });

  await test('htmlToText drops a caption with its picture', () => {
    const src = `/api/attachments/${IMG_ID}/download`;
    const text = htmlToText(`<figure><img src="${src}" alt="x" /><figcaption>GLGQR.png</figcaption></figure><p>Hello</p>`);
    assert.ok(!text.includes('GLGQR'), `caption text leaked: ${text}`);
    assert.ok(text.includes('Hello'), `body lost: ${text}`);
  });
  await test('JWT secret: refuses to run without one outside development', () => {
    const before = { secret: process.env.JWT_SECRET, env: process.env.APP_ENV, nodeEnv: process.env.NODE_ENV };
    try {
      process.env.APP_ENV = 'production';
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_SECRET;
      assert.throws(() => jwtSecret(), /JWT_SECRET is not set/);
      process.env.JWT_SECRET = 'too-short';
      assert.throws(() => jwtSecret(), /too short/);
      process.env.JWT_SECRET = 'a-properly-long-production-secret';
      assert.strictEqual(jwtSecret(), 'a-properly-long-production-secret');

      process.env.APP_ENV = 'development';
      process.env.NODE_ENV = 'development';
      delete process.env.JWT_SECRET;
      assert.strictEqual(jwtSecret(), 'dev_only_secret_change_me', 'development keeps the local fallback');
    } finally {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  await test('sanitizer keeps manual tables with tables on, drops attrs and without it', () => {
    const tbl = '<table><tbody><tr><th>A</th><td onclick="alert(1)" style="position:fixed">B</td></tr></tbody></table>';
    const manual = sanitizeHtml(tbl, { ...MANUAL, tables: true });
    assert.ok(manual.includes('<table>') && manual.includes('<th>A</th>') && manual.includes('<td>B</td>'), `manual table lost: ${manual}`);
    assert.ok(!manual.includes('onclick') && !manual.includes('position'), 'table attributes dropped');
    const plain = sanitizeHtml(tbl, MANUAL);
    assert.ok(!plain.includes('<table') && !plain.includes('<td>'), 'table dropped without tables on');
    assert.ok(!sanitizeHtml(tbl, { images: true }).includes('<table'), 'announcements never carry a table');
  });

  await test('sanitizer keeps merged table cells (colspan/rowspan) inside the allowed range', () => {
    const tbl = '<table><tbody><tr><th colspan="2" rowspan="2">H</th><td colspan="3">C</td></tr></tbody></table>';
    const out = sanitizeHtml(tbl, { ...MANUAL, tables: true });
    assert.ok(out.includes('<th colspan="2" rowspan="2">H</th>'), `merged header lost: ${out}`);
    assert.ok(out.includes('<td colspan="3">C</td>'), `merged cell lost: ${out}`);
    for (const bad of ['colspan="0"', 'colspan="1"', 'colspan="11"', 'colspan="2;position:fixed"', 'rowspan="-2"', 'rowspan="21"']) {
      const out2 = sanitizeHtml(`<table><tbody><tr><th ${bad}>X</th></tr></tbody></table>`, { ...MANUAL, tables: true });
      assert.ok(!/colspan|rowspan|position/i.test(out2), `bad span survived: ${bad} -> ${out2}`);
    }
    const plain = sanitizeHtml(tbl, MANUAL);
    assert.ok(!plain.includes('<table') && !plain.includes('colspan'), 'merged table dropped without tables on');
  });

  await test('sanitizer keeps manual font/size/color on a span and table cells only when enabled', () => {
    const span = sanitizeHtml('<p><span style="font-family: \'Padauk\'; font-size: 18px; color: #dc2626">run</span></p>', MANUAL);
    assert.ok(span.includes("font-family: 'Padauk'"), `span font lost: ${span}`);
    assert.ok(span.includes('font-size: 18px'), `span size lost: ${span}`);
    assert.ok(span.includes('color: #dc2626'), `span color lost: ${span}`);
    const ann = sanitizeHtml('<p><span style="font-family: \'Padauk\'; font-size: 18px; color: #dc2626">run</span></p>');
    assert.ok(!/font-family|font-size|color:/i.test(ann), `announcement gained manual styling: ${ann}`);
    const cell = sanitizeHtml('<table><tbody><tr><th style="font-family: Padauk; font-size: 16px; color: #2563eb">H</th></tr></tbody></table>', { ...MANUAL, tables: true });
    assert.ok(cell.includes("font-family: 'Padauk'") && cell.includes('font-size: 16px') && cell.includes('color: #2563eb'), `cell styling lost: ${cell}`);
    const fig = sanitizeHtml('<span style="font-family: Padauk">x</span><figure style="font-family: Padauk"><figcaption style="font-family: Padauk">c</figcaption></figure>', MANUAL);
    assert.ok(fig.includes("<span style=\"font-family: 'Padauk'\">x</span>"), `span font lost: ${fig}`);
    assert.ok(!/font-family: 'Padauk'[^<]*<figcaption|<figcaption[^>]*font-family/i.test(fig), `figure/caption gained a font: ${fig}`);
  });

  await test('sanitizer keeps table column widths and row heights only when tables on', () => {
    const tbl = '<table><colgroup><col style="width: 33.33%" /></colgroup><tbody><tr style="height: 48px"><th>A</th></tr></tbody></table>';
    const out = sanitizeHtml(tbl, { ...MANUAL, tables: true });
    assert.ok(out.includes('<colgroup><col style="width: 33.33%" /></colgroup>'), `column width lost: ${out}`);
    assert.ok(out.includes('<tr style="height: 48px">'), `row height lost: ${out}`);
    const bad = sanitizeHtml('<table><colgroup><col style="width: 1%; position: fixed" /><col style="width: 150%" /></colgroup><tbody><tr style="height: 5px; color: red"><td>x</td></tr></tbody></table>', { ...MANUAL, tables: true });
    assert.ok(!/width:\s*1%|width:\s*150%|position|color|height/i.test(bad), `bad resize attrs survived: ${bad}`);
    const plain = sanitizeHtml(tbl, MANUAL);
    assert.ok(!/<col|height/i.test(plain), `resize markup kept without tables: ${plain}`);
  });

  const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
  console.log(summary);
  if (failures.length) process.exit(1);
})();
