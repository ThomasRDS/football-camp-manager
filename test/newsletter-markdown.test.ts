import assert from "node:assert/strict";
import { test } from "node:test";
import { renderNewsletterMarkdown, renderNewsletterPlainText } from "../src/newsletter-markdown";

test("newsletter Markdown renders common formatting and safe links", () => {
  const html = renderNewsletterMarkdown(
    "# Hallo\n\n**Wichtig** und *kursiv* mit [Link](https://example.test/a?x=1&y=2)\n\n- Eins\n- Zwei\n\n> Hinweis",
    () => undefined
  );
  assert.match(html, /<h1>Hallo<\/h1>/);
  assert.match(html, /<strong>Wichtig<\/strong>/);
  assert.match(html, /<em>kursiv<\/em>/);
  assert.match(html, /href="https:\/\/example\.test\/a\?x=1&amp;y=2"/);
  assert.match(html, /<ul>\n<li>Eins<\/li>\n<li>Zwei<\/li>\n<\/ul>/);
  assert.match(html, /<blockquote><p>Hinweis<\/p><\/blockquote>/);
});

test("newsletter Markdown escapes raw HTML and unsafe link protocols", () => {
  const html = renderNewsletterMarkdown(
    '<img src=x onerror="alert(1)"> [gefährlich](javascript:alert(1))',
    () => undefined
  );
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(html, /<img src=x|href="javascript:/);
});

test("newsletter Markdown embeds image markers using the supplied URL", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const html = renderNewsletterMarkdown(`![Camp & Team](newsletter-image:${id})`, () => `cid:image-${id}`);
  assert.match(html, new RegExp(`<img src="cid:image-${id}" alt="Camp &amp; Team"`));
});

test("newsletter plain text removes Markdown syntax without losing links or image descriptions", () => {
  const text = renderNewsletterPlainText(
    `## Hallo\n\n**Wichtig** [Camp](https://example.test)\n\n![Logo](newsletter-image:123e4567-e89b-42d3-a456-426614174000)`
  );
  assert.equal(text, "Hallo\n\nWichtig Camp (https://example.test)\n\n[Bild: Logo]");
});
