// Safety helpers. These are guard rails, not a security boundary: the element
// descriptions they look at come from the page itself. They exist to make an
// LLM mistake or a prompt injection ask the user first instead of acting silently.

export const RISKY =
  /\b(buy|purchase|pay|payment|checkout|check out|place (?:the )?order|order now|delete|remove|erase|destroy|submit|confirm|send|publish|sign ?out|log ?out|unsubscribe|deactivate|close account|cancel|transfer|donate|subscribe|upgrade|book now|reserve)\b/i;

// Vietnamese equivalents. \b only understands ASCII, so word edges are spelled out with
// Unicode lookarounds; the text is NFC-normalised first because Vietnamese is often stored decomposed.
export const RISKY_VI =
  /(?<![\p{L}\p{N}])(nộp bài|nộp|thanh toán|mua ngay|mua|đặt hàng|đặt chỗ|xóa|xoá|gửi|xác nhận|đăng xuất|đăng ký|hủy|huỷ|hoàn tất|kết thúc|chuyển khoản|quyên góp|nâng cấp)(?![\p{L}\p{N}])/iu;

export const isHttpUrl = (u) => {
  try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; }
};

/** "www.example.com" -> "example.com" */
export const baseHost = (hostname) => hostname.toLowerCase().replace(/^www\./, '');

/** True when `hostname` is the target site or one of its subdomains. */
export function sameSite(hostname, base) {
  const h = baseHost(hostname);
  return h === base || h.endsWith(`.${base}`);
}

/** Canonical form used to decide whether a URL was already visited. */
export function normalizeUrl(u) {
  try {
    const url = new URL(u);
    url.hash = '';
    let s = url.href;
    if (url.pathname !== '/' && !url.search && s.endsWith('/')) s = s.slice(0, -1);
    return s;
  } catch {
    return String(u);
  }
}

function hrefHint(href) {
  if (!href) return '';
  try {
    const u = new URL(href);
    return decodeURIComponent(`${u.pathname} ${u.search}`).replace(/[/_\-.=&?+]/g, ' ');
  } catch {
    return '';
  }
}

/**
 * Why this element needs the user's approval, or null when it can go ahead.
 * `d` is the description from the in-page library (see browser.mjs).
 */
export function riskReason(d, base, { typing = false, submitting = false } = {}) {
  if (typing && !submitting) return null; // filling a field changes nothing by itself
  const submits = d.isSubmit || submitting;
  if (d.formHasPayment && submits) return 'Submits a form that asks for payment details.';
  if (d.formHasPassword && submits) return 'Submits a form with a password field (login or account change).';
  const label = `${d.name} ${hrefHint(d.href)}`;
  const m = RISKY.exec(label) || RISKY_VI.exec(label.normalize('NFC'));
  if (m) return `Looks like a "${m[1].toLowerCase()}" action.`;
  if (d.href) {
    try {
      const u = new URL(d.href);
      if (!/^https?:$/.test(u.protocol)) return `Link uses the ${u.protocol} scheme.`;
      if (!sameSite(u.hostname, base)) return `Opens a link outside the target site (${u.hostname}).`;
    } catch { /* ignore unparsable href */ }
  }
  return null;
}
