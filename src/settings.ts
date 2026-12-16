import { z } from "zod";
import type { Db } from "./db/db.js";

export const DEDUPE_KEYS = ["place_id", "phone", "domain", "name_city"] as const;
export type DedupeKey = (typeof DEDUPE_KEYS)[number];

export const REQUIRABLE_FIELDS = [
  "business_name",
  "phone_e164",
  "website_domain",
  "email",
  "address",
  "city",
  "region",
  "postal_code",
  "category",
] as const;
export type RequirableField = (typeof REQUIRABLE_FIELDS)[number];

const settingsSchema = z.object({
  // Decided 30 Nov 2026: the same Google place ID or the same phone number. Website and
  // name-and-city stay available but are off, so two locations of one chain are separate leads.
  dedupeKeys: z.array(z.enum(DEDUPE_KEYS)),
  // Websites that many unrelated businesses share. A match on one of these is not a duplicate.
  sharedDomains: z.array(z.string()),
  // TODO (briefing question 1): confirm the real lead criteria. A lead missing any of these is
  // kept, marked invalid, and never reaches review.
  requiredFields: z.array(z.enum(REQUIRABLE_FIELDS)),
  // Country assumed for phone numbers written without a country code.
  defaultCountry: z.string().length(2),
  // Enrichment spending. A run is refused when it could take the month over the cap.
  enrichMonthlyCapUsd: z.number().min(0).max(5000),
  // The most one lead can cost on Apify's price list: place + website contacts + one named person.
  enrichMaxPerLeadUsd: z.number().min(0.001).max(1),
  // How many of each place's newest Google reviews enrichment reads, for the review columns of
  // the export (owner responses, recent and bad reviews). 0 reads none. Each review costs money.
  enrichReviewsPerLead: z.number().int().min(0).max(500),
  // The two paid contact add-ons of a lookup (switches asked for by Ericah on 15 Dec 2026).
  // enrichContacts: the business email, Facebook and Instagram, read from the business's website.
  // enrichPeople: one named owner or executive, charged only when one is found.
  enrichContacts: z.boolean(),
  enrichPeople: z.boolean(),
  // A lead needs at least this many Google reviews to be enriched (asked for by Ericah on
  // 3 Dec 2026: 9 or more). A lead with fewer is rejected with that reason. 0 switches it off.
  enrichMinReviews: z.number().int().min(0).max(10000),
  // Hands-free (decided 2 Dec 2026): enrichment starts by itself within the monthly cap, leads
  // that passed every check are approved without a reviewer, and the export batch is prepared.
  // The one approval left is an admin's, on the batch.
  handsFree: z.boolean(),
  // Review without a reviewer (asked for by Ericah on 2 Dec 2026): a lead that was looked up in
  // VICIdial and enriched is approved by itself, and a business Google marks as permanently
  // closed is rejected. Nothing is spent and nothing leaves the app, so this is separate from
  // hands-free. Review is then only for leads someone asked for more information on.
  autoApprove: z.boolean(),
  // Sorting by industry (16 Dec 2026; before that, a check for leads that did not fit their
  // scrape): an export is split into one batch per industry, the way the VICIdial lists are.
  categoryCheck: z.boolean(),
  // Words that rule a lead out, found anywhere in its name, category or website (Alonso's review,
  // 16 Dec 2026: "if a lead mentions holistic or Reiki, we can't work it"). See filters.ts.
  blockedWords: z.array(z.string().min(4).max(60)).max(50),
  // VICIdial list ids the team keeps as do-not-call lists. A lead whose number the live lookup
  // finds in one of them is blocked as DNC, not just held back as already in VICIdial.
  viciDncListIds: z.array(z.string().regex(/^\d{1,14}$/)).max(200),
});

export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
  dedupeKeys: ["place_id", "phone"],
  sharedDomains: [
    "facebook.com",
    "m.facebook.com",
    "instagram.com",
    "linktr.ee",
    "yelp.com",
    "google.com",
    "business.site",
    "sites.google.com",
    "linkedin.com",
    "twitter.com",
    "x.com",
    "tiktok.com",
    "youtube.com",
    "wixsite.com",
    "square.site",
    "vagaro.com",
    "mindbodyonline.com",
    "booksy.com",
    "squareup.com",
    "bit.ly",
  ],
  requiredFields: ["business_name", "phone_e164"],
  defaultCountry: "US",
  // TODO: starting value, not yet confirmed by the team. Admins change it in Settings.
  enrichMonthlyCapUsd: 25,
  // Place $0.003 + place details $0.002 + website contacts $0.002 + one named person $0.005.
  enrichMaxPerLeadUsd: 0.012,
  // The lead team's own Apify task read 100 reviews per place.
  // 0 since 4 Dec 2026: reading 100 reviews a lead made a run cost about five times as much
  // ($0.03 a lead against $0.006). An admin can turn it back on in Settings.
  enrichReviewsPerLead: 0,
  // Both on, as every run was before the switches existed.
  enrichContacts: true,
  enrichPeople: true,
  enrichMinReviews: 9,
  // Off until an admin ticks it in Settings, so the first automatic spend is a person's choice.
  handsFree: false,
  autoApprove: true,
  categoryCheck: true,
  blockedWords: ["holistic", "reiki"],
  // The lists Ericah pointed out on 1 Dec 2026: Z-DNC, Z-DNC-MATCH, DNCC, DC DISCONNECTED, CORP,
  // DNC, DNCL, JAZZERCISE DNC, and the C007 copies of DC DISCONNECTED, CORP, DNC and DNCL (999920 to
  // 999923). Admins change the set in Settings.
  viciDncListIds: ["999901", "999905", "999912", "999913", "999914", "999915", "999916", "999917", "999920", "999921", "999922", "999923"],
};

export async function loadSettings(db: Db): Promise<Settings> {
  const rows = (await db.query<{ key: string; value: unknown }>("SELECT key, value FROM settings")).rows;
  const stored: Record<string, unknown> = {};
  for (const row of rows) stored[row.key] = row.value;
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  const parsed = settingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export async function saveSettings(db: Db, next: Settings, userId: number): Promise<Settings> {
  const clean = settingsSchema.parse({
    ...next,
    defaultCountry: next.defaultCountry.trim().toUpperCase(),
    sharedDomains: [...new Set(next.sharedDomains.map((domain) => domain.trim().toLowerCase()).filter(Boolean))],
    viciDncListIds: [...new Set(next.viciDncListIds.map((id) => id.trim()).filter(Boolean))],
  });
  for (const [key, value] of Object.entries(clean)) {
    await db.query(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, JSON.stringify(value), userId],
    );
  }
  return clean;
}
