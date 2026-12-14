import { isUsState, normalizePhone } from "./normalize.js";

export const LEAD_FIELDS = [
  "business_name",
  "phone",
  "website",
  "email",
  "owner_name",
  "address",
  "city",
  "region",
  "postal_code",
  "country",
  "category",
  "place_id",
] as const;
export type LeadField = (typeof LEAD_FIELDS)[number];

export const FIELD_LABELS: Record<LeadField, string> = {
  business_name: "Business name",
  phone: "Phone",
  website: "Website",
  email: "Email",
  owner_name: "Owner name",
  address: "Street address",
  city: "City",
  region: "State / region",
  postal_code: "ZIP / postal code",
  country: "Country",
  category: "Category",
  place_id: "Google place ID",
};

// Which file column feeds each lead field. An empty string means "not in this file".
export type ColumnMapping = Record<LeadField, string>;

const SYNONYMS: Record<LeadField, string[]> = {
  business_name: ["business name", "company name", "company", "business", "name", "title", "place name", "store name", "google title"],
  phone: ["phone", "phone number", "telephone", "tel", "phone 1", "contact phone", "business phone", "mobile"],
  website: ["website", "web site", "url", "site", "domain", "homepage", "web", "website url"],
  email: ["email", "e-mail", "email address", "contact email"],
  owner_name: ["owner", "owner name", "contact name", "contact", "full name", "decision maker"],
  address: ["address", "street", "street address", "address 1", "full address", "address line 1"],
  city: ["city", "town", "locality"],
  region: ["state", "region", "province", "state/region", "st"],
  postal_code: ["zip", "zip code", "postal code", "postcode", "postal"],
  country: ["country", "country code"],
  category: ["category", "categories", "industry", "type", "vertical", "business type", "niche", "category name", "categoryname", "google categoryname"],
  place_id: ["place id", "placeid", "google place id", "google placeid"],
};

const simplify = (value: string) => value.toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();

// A first guess at the mapping from the header names. The person uploading always confirms it.
export function guessMapping(headers: string[], saved?: Partial<ColumnMapping> | null): ColumnMapping {
  const mapping = {} as ColumnMapping;
  const used = new Set<string>();

  for (const field of LEAD_FIELDS) {
    const remembered = saved?.[field];
    if (remembered && headers.includes(remembered)) {
      mapping[field] = remembered;
      used.add(remembered);
    } else {
      mapping[field] = "";
    }
  }

  for (const field of LEAD_FIELDS) {
    if (mapping[field]) continue;
    for (const synonym of SYNONYMS[field]) {
      const hit = headers.find((header) => !used.has(header) && simplify(header) === synonym);
      if (hit) {
        mapping[field] = hit;
        used.add(hit);
        break;
      }
    }
  }
  return mapping;
}

export function cleanMapping(input: Record<string, unknown>, headers: string[]): ColumnMapping {
  const mapping = {} as ColumnMapping;
  for (const field of LEAD_FIELDS) {
    const value = input[field];
    mapping[field] = typeof value === "string" && headers.includes(value) ? value : "";
  }
  return mapping;
}
// ---- Matching without a person (asked for by Ericah on 14 Dec 2026) ---------------------------
// The columns are matched in three steps: what this source's last import used, then the column
// names, then what the columns hold (a column of phone numbers is the phone, whatever it is
// called). The import goes on by itself only when nothing is in doubt; every doubt is a sentence
// a person reads on the matching page.

export type MatchHow = "remembered" | "name" | "values";
export const HOW_LABEL: Record<MatchHow, string> = {
  remembered: "as in this source's last import",
  name: "by the column's name",
  values: "by what the column holds",
};
export type AutoMatch = {
  mapping: ColumnMapping;
  how: Partial<Record<LeadField, MatchHow>>;
  // Why a person has to look. Empty: sure enough to import without one.
  doubts: string[];
};

// A link to Google Maps or to a picture is an address on the web, but not the business's website.
const NOT_A_WEBSITE = /google\.[a-z.]+\/maps|maps\.google\.|goo\.gl\/maps|maps\.app\.goo\.gl|googleusercontent\.com|\.(jpe?g|png|gif|webp)(\?|$)/i;
const EMPTY_CELL = /^(null|undefined|none|n\/a|nan)$/i;

// The fields a column can be recognised for by its values, most telling first. Business name,
// city, category and owner are words like any other, so those are matched by name only.
function detectors(country: string): [LeadField, (value: string) => boolean][] {
  return [
    ["place_id", (value) => /^ChIJ[\w-]{10,}$/.test(value)],
    ["email", (value) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(value)],
    ["website", (value) => !value.includes("@") && !NOT_A_WEBSITE.test(value) && /^((https?:\/\/|www\.)\S+|[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(\/\S*)?)$/i.test(value)],
    ["phone", (value) => /\d{3}/.test(value) && normalizePhone(value, country) !== null],
    ["postal_code", (value) => /^\d{5}(-?\d{4})?$/.test(value) || /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/i.test(value)],
    ["region", (value) => isUsState(value)],
    ["address", (value) => /^\d+[A-Za-z]?\s+\S*[A-Za-z]{2,}/.test(value)],
  ];
}

// A column counts as holding a kind of value when at least this share of its filled cells do,
// and it has at least this many filled cells among the rows looked at.
const SHARE_NEEDED = 0.8;
const CELLS_NEEDED = 3;

export function autoMatch(
  headers: string[],
  rows: Record<string, string>[],
  options: { saved?: Partial<ColumnMapping> | null; required?: string[]; country?: string } = {},
): AutoMatch {
  const mapping = guessMapping(headers, options.saved);
  const how: Partial<Record<LeadField, MatchHow>> = {};
  const doubts: string[] = [];
  for (const field of LEAD_FIELDS) {
    if (mapping[field]) how[field] = options.saved?.[field] === mapping[field] ? "remembered" : "name";
  }
  const used = new Set(Object.values(mapping).filter(Boolean));

  const filled = new Map<string, string[]>();
  for (const header of headers) {
    filled.set(header, rows.map((row) => (row[header] ?? "").trim()).filter((value) => value !== "" && !EMPTY_CELL.test(value)));
  }
  for (const [field, looksRight] of detectors(options.country ?? "US")) {
    if (mapping[field]) continue;
    const fits = headers
      .filter((header) => !used.has(header))
      .map((header) => {
        const cells = filled.get(header)!;
        return { header, cells: cells.length, share: cells.length === 0 ? 0 : cells.filter(looksRight).length / cells.length };
      })
      .filter((column) => column.cells >= CELLS_NEEDED && column.share >= SHARE_NEEDED)
      .sort((a, b) => b.share - a.share || b.cells - a.cells);
    if (fits.length === 0) continue;
    // The best one is offered either way; with a second one in the running a person decides.
    mapping[field] = fits[0]!.header;
    how[field] = "values";
    used.add(fits[0]!.header);
    if (fits.length > 1) doubts.push(`Two columns both look like the ${FIELD_LABELS[field].toLowerCase()}: "${fits[0]!.header}" and "${fits[1]!.header}". "${fits[0]!.header}" is picked below; check it.`);
  }

  const required = new Set((options.required ?? []).map((field) => (field === "phone_e164" ? "phone" : field === "website_domain" ? "website" : field)));
  for (const field of LEAD_FIELDS) {
    if (mapping[field]) continue;
    const before = options.saved?.[field];
    if (required.has(field)) doubts.push(`No column was found for the ${FIELD_LABELS[field].toLowerCase()}, which a lead must have.`);
    else if (before) doubts.push(`Last time this source's "${before}" column gave the ${FIELD_LABELS[field].toLowerCase()}. This file has no such column, and no other was found for it.`);
  }
  return { mapping, how, doubts };
}
