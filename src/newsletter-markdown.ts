function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]!);
}

function safeLink(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:"
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function renderInline(
  value: string,
  imageUrl: (id: string) => string | undefined
): string {
  const protectedHtml: string[] = [];
  const marker = `\u0000${Math.random().toString(36).slice(2)}_`;
  const protect = (html: string) => {
    const key = `${marker}${protectedHtml.length}\u0000`;
    protectedHtml.push(html);
    return key;
  };
  const withLinksAndImages = value.replace(
    /!\[([^\]\n]*)\]\(newsletter-image:([0-9a-f-]{36})\)|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<]+)/gi,
    (match, alt: string, imageId: string, label: string, link: string, bareUrl: string) => {
      if (imageId) {
        const source = imageUrl(imageId);
        return source
          ? protect(`<img src="${escapeHtml(source)}" alt="${escapeHtml(alt)}" style="display:block;max-width:100%;height:auto;margin:16px 0">`)
          : escapeHtml(match);
      }
      const target = safeLink(link || bareUrl);
      if (!target) return escapeHtml(match);
      const text = label ? escapeHtml(label) : escapeHtml(bareUrl);
      return protect(`<a href="${escapeHtml(target)}">${text}</a>`);
    }
  );
  let html = escapeHtml(withLinksAndImages);
  const codeSpans: string[] = [];
  const codeMarker = `\u0001${Math.random().toString(36).slice(2)}_`;
  html = html.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const key = `${codeMarker}${codeSpans.length}\u0001`;
    codeSpans.push(`<code>${code}</code>`);
    return key;
  });
  html = html
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__(.+?)__/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>")
    .replace(/(?<!_)_([^_\n]+)_(?!_)/g, "<em>$1</em>")
    .replace(/\n/g, "<br>");
  html = html.replace(new RegExp(`${codeMarker}(\\d+)\\u0001`, "g"),
    (_match, index: string) => codeSpans[Number(index)] ?? "");
  return html.replace(new RegExp(`${marker}(\\d+)\\u0000`, "g"),
    (_match, index: string) => protectedHtml[Number(index)] ?? "");
}

export function renderNewsletterMarkdown(
  markdown: string,
  imageUrl: (id: string) => string | undefined
): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let listType: "ul" | "ol" | undefined;
  const closeList = () => {
    if (listType) blocks.push(`</${listType}>`);
    listType = undefined;
  };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(`<p>${renderInline(paragraph.join("\n"), imageUrl)}</p>`);
    paragraph = [];
  };

  for (const line of lines) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const unorderedItem = /^\s*[-*+]\s+(.+)$/.exec(line);
    const orderedItem = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInline(heading[2], imageUrl)}</h${level}>`);
      continue;
    }
    if (unorderedItem || orderedItem) {
      flushParagraph();
      const nextType = unorderedItem ? "ul" : "ol";
      if (listType !== nextType) {
        closeList();
        listType = nextType;
        blocks.push(`<${listType}>`);
      }
      blocks.push(`<li>${renderInline((unorderedItem ?? orderedItem)![1], imageUrl)}</li>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushParagraph();
      closeList();
      blocks.push(`<blockquote><p>${renderInline(line.replace(/^>\s?/, ""), imageUrl)}</p></blockquote>`);
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      flushParagraph();
      closeList();
      blocks.push("<hr>");
      continue;
    }
    closeList();
    paragraph.push(line);
  }
  flushParagraph();
  closeList();
  return blocks.join("\n");
}

export function renderNewsletterPlainText(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n")
    .replace(/!\[([^\]]*)\]\(newsletter-image:[0-9a-f-]{36}\)/gi, "[Bild: $1]")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/gi, "$1 ($2)")
    .replace(/^\s{0,3}#{1,3}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:---+|___+|\*\*\*+)\s*$/gm, "")
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, "$1$2")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)|(?<!_)_([^_\n]+)_(?!_)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/(^|\s)(https?:\/\/[^\s<]+)/g, "$1$2")
    .trim();
}
