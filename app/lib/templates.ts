/**
 * Meta-tag and alt-text templates: "{{title}} | {{shop}}". Unknown or empty
 * placeholders render empty, and the separators they leave dangling are
 * tidied: "Shoes |  | Shop" → "Shoes | Shop".
 */

export interface TemplateVars {
  title?: string;
  shop?: string;
  vendor?: string;
  type?: string;
  price?: string;
  description?: string;
  variant?: string;
  blog?: string;
}

export const PLACEHOLDERS: { key: keyof TemplateVars; label: string }[] = [
  { key: "title", label: "Item title" },
  { key: "shop", label: "Store name" },
  { key: "vendor", label: "Vendor (products)" },
  { key: "type", label: "Product type" },
  { key: "price", label: "Price (products)" },
  { key: "description", label: "Start of the description" },
  { key: "variant", label: "Variant (alt text)" },
  { key: "blog", label: "Blog name (posts)" },
];

/** What search results show; longer gets cut. */
export const LIMITS = { title: 60, description: 155, alt: 125 } as const;

// "|", "·", or a dash with spaces around it. A hyphen inside "T-shirt" is not a separator.
const SEPARATOR = /(\s*\|\s*|\s*·\s*|\s+[-–—]\s+)/;

export function renderTemplate(template: string, vars: TemplateVars, maxLength?: number): string {
  const filled = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) =>
    (vars[key as keyof TemplateVars] ?? "").replace(/\s+/g, " ").trim(),
  );
  // Split into text, separator, text, …; drop empty text pieces and the
  // separator in front of each, so no separator leads, trails or doubles.
  const pieces = ` ${filled} `.split(SEPARATOR);
  let out = "";
  for (let i = 0; i < pieces.length; i += 2) {
    const text = pieces[i].replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (out) out += ` ${pieces[i - 1].trim()} `.replace(/^\s+$/, " ");
    out += text;
  }
  return maxLength ? truncate(out, maxLength) : out;
}

/** Cuts at the last word boundary within `max`; only a single over-long word is cut mid-word. No ellipsis. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : text.slice(0, max)).replace(/[\s,.;:|\-–—]+$/, "");
}

/** Whole leading sentences of a text, up to `max` characters. */
export function excerpt(text: string, max = 150): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  let out = "";
  for (const sentence of clean.match(/[^.!?]+[.!?]+/g) ?? []) {
    if ((out + sentence).length > max) break;
    out += sentence;
  }
  return out.trim() || truncate(clean, max);
}

/** "29.00" + "USD" → "$29.00"; falls back to "29.00 USD" for unknown currencies. */
export function formatPrice(amount: string | null | undefined, currency: string | null | undefined): string {
  if (!amount) return "";
  const value = Number(amount);
  if (!Number.isFinite(value)) return "";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format(value);
  } catch {
    return `${amount} ${currency ?? ""}`.trim();
  }
}
