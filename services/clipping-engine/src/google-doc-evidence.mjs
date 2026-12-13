const GOOGLE_DOC_HOST = 'docs.google.com';
const GOOGLE_REDIRECT_HOSTS = new Set(['google.com', 'www.google.com']);
const GOOGLE_DOC_PATH = /^\/document\/d\/([A-Za-z0-9_-]+)(?:\/|$)/u;
const MAX_GOOGLE_DOC_EXPORT_BYTES = 1_000_000;

export function googleDocumentId(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'https:' || parsed.hostname !== GOOGLE_DOC_HOST
        || parsed.username || parsed.password) return null;
    return GOOGLE_DOC_PATH.exec(parsed.pathname)?.[1] || null;
  } catch {
    return null;
  }
}

export function buildGoogleDocumentExportUrl(value) {
  const documentId = googleDocumentId(value);
  if (!documentId) throw new Error('Google Docs evidence URL is not a public document path.');
  return `https://${GOOGLE_DOC_HOST}/document/d/${documentId}/export?format=html`;
}

export function unwrapGoogleRedirectUrl(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (!GOOGLE_REDIRECT_HOSTS.has(parsed.hostname) || parsed.pathname !== '/url') {
      return parsed.toString();
    }
    const target = new URL(parsed.searchParams.get('q') || '');
    return target.protocol === 'https:' && !target.username && !target.password
      ? target.toString()
      : null;
  } catch {
    return null;
  }
}

export function buildGoogleDocumentEvidenceRunCode({ targetUrl, maximumChars }) {
  const documentId = googleDocumentId(targetUrl);
  const exportUrl = buildGoogleDocumentExportUrl(targetUrl);
  const boundedCharacters = Math.max(1_000, Math.min(30_000, Number(maximumChars || 20_000)));
  return `async (page) => {
    const targetUrl = ${JSON.stringify(targetUrl)};
    const exportUrl = ${JSON.stringify(exportUrl)};
    const expectedDocumentId = ${JSON.stringify(documentId)};
    const maximumBytes = ${MAX_GOOGLE_DOC_EXPORT_BYTES};
    const maximumChars = ${boundedCharacters};
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await fetch(exportUrl, {
        redirect: 'follow',
        signal: controller.signal,
        headers: { Accept: 'text/html' },
      });
    } catch (error) {
      return { status: error?.name === 'AbortError' ? 'fetch_timeout' : 'fetch_failed', url: targetUrl };
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) return { status: 'http_error', url: targetUrl, http_status: response.status };
    const finalUrl = new URL(response.url);
    const finalMatch = /^\\/document\\/d\\/([A-Za-z0-9_-]+)(?:\\/|$)/u.exec(finalUrl.pathname);
    if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== 'docs.google.com'
        || finalMatch?.[1] !== expectedDocumentId) {
      return { status: 'blocked_redirect', url: finalUrl.toString() };
    }
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('text/html')) {
      return { status: 'unsupported_content_type', url: targetUrl };
    }
    const declaredLength = Number(response.headers.get('content-length') || 0);
    if (declaredLength > maximumBytes) return { status: 'response_too_large', url: targetUrl };
    if (!response.body) return { status: 'empty_response', url: targetUrl };
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        return { status: 'response_too_large', url: targetUrl };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const html = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return page.evaluate(({ documentHtml, sourceUrl, characterLimit }) => {
      const normalize = (value) => String(value || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
      const parsed = new DOMParser().parseFromString(documentHtml, 'text/html');
      parsed.querySelectorAll('script,style,noscript').forEach((element) => element.remove());
      const blockTags = new Set([
        'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DIV', 'FOOTER', 'H1', 'H2', 'H3',
        'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'P', 'PRE', 'SECTION', 'TD', 'TH', 'TR',
      ]);
      let rawText = '';
      const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          rawText += node.nodeValue || '';
          return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const block = blockTags.has(node.tagName);
        if (block) rawText += '\\n';
        for (const child of node.childNodes) walk(child);
        if (block) rawText += '\\n';
      };
      walk(parsed.body);
      const fullBody = rawText.split(/\\r?\\n/g).map(normalize).filter(Boolean).join('\\n');
      const links = Array.from(parsed.querySelectorAll('a[href]')).map((link) => {
        const label = normalize(link.textContent).slice(0, 300);
        let url = '';
        try {
          const parsedUrl = new URL(link.getAttribute('href') || '', sourceUrl);
          if (['google.com', 'www.google.com'].includes(parsedUrl.hostname)
              && parsedUrl.pathname === '/url') {
            url = new URL(parsedUrl.searchParams.get('q') || '').toString();
          } else {
            url = parsedUrl.toString();
          }
        } catch {}
        return { label, url };
      }).filter((link) => /^https:\\/\\//i.test(link.url))
        .filter((link, index, all) => all.findIndex((item) => item.url === link.url) === index)
        .slice(0, 100);
      return {
        status: 'captured',
        url: sourceUrl,
        title: normalize(parsed.title || parsed.querySelector('h1')?.textContent || 'Google Document'),
        body: fullBody.slice(0, characterLimit),
        body_truncated: fullBody.length > characterLimit,
        links,
      };
    }, { documentHtml: html, sourceUrl: targetUrl, characterLimit: maximumChars });
  }`;
}
