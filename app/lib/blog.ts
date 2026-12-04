/**
 * Article outlines, shared by the server and the editor. In the editor an
 * outline is plain text: "## Heading" lines, each followed by "- point" lines.
 */

export type OutlineSection = { heading: string; points: string[] };

/** Products one article can feature. */
export const PRODUCTS_MAX = 5;
export const OUTLINE_MAX_SECTIONS = 12;
export const OUTLINE_MAX_POINTS = 6;

export const DRAFT_STATUS = ["outlined", "writing", "draft", "published", "failed"] as const;
export type DraftStatus = (typeof DRAFT_STATUS)[number];

const clean = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function cleanOutline(input: unknown): OutlineSection[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((s) => {
      const section = (s ?? {}) as { heading?: unknown; points?: unknown };
      return {
        heading: clean(String(section.heading ?? ""), 150),
        points: (Array.isArray(section.points) ? section.points : [])
          .map((p) => clean(String(p ?? ""), 300))
          .filter(Boolean)
          .slice(0, OUTLINE_MAX_POINTS),
      };
    })
    .filter((s) => s.heading)
    .slice(0, OUTLINE_MAX_SECTIONS);
}

export function formatOutline(outline: OutlineSection[]): string {
  return outline.map((s) => [`## ${s.heading}`, ...s.points.map((p) => `- ${p}`)].join("\n")).join("\n\n");
}

/** Reads the editor text back. Any line that isn't a "- point" starts a section. */
export function parseOutline(text: string): OutlineSection[] {
  const sections: OutlineSection[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const point = /^[-*•]\s*(.+)$/.exec(line);
    if (point && sections.length) sections[sections.length - 1].points.push(point[1]);
    else sections.push({ heading: line.replace(/^#+\s*/, ""), points: [] });
  }
  return cleanOutline(sections);
}

/** A <input type="datetime-local"> value plus the browser's UTC offset → a Date, or null. */
export function parseLocalDateTime(value: string, offsetMinutes: number): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match || !Number.isFinite(offsetMinutes)) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  // getTimezoneOffset() is UTC minus local time, in minutes.
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi) + offsetMinutes * 60_000);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function wordCount(html: string): number {
  const text = html.replace(/<[^>]+>/g, " ").trim();
  return text ? text.split(/\s+/).length : 0;
}
