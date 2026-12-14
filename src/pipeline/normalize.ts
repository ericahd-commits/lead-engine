import { findPhoneNumbersInText, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export function cleanText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
}

// A phone number in E.164 (+14155550123), or null when the text holds no valid number.
// A cell with several numbers ("555-1234 / 555-9999") gives the first valid one.
export function normalizePhone(raw: unknown, defaultCountry: string): string | null {
  const text = cleanText(raw);
  if (!text) return null;
  const country = defaultCountry.toUpperCase() as CountryCode;

  try {
    const direct = parsePhoneNumberFromString(text, country);
    if (direct?.isValid()) return direct.number;
  } catch {
    // fall through to the search below
  }

  try {
    for (const found of findPhoneNumbersInText(text, country)) {
      if (found.number.isValid()) return found.number.number;
    }
  } catch {
    // unknown country code or unparseable text
  }
  return null;
}

// The national number and calling code a dialer wants, from an E.164 number.
export function splitPhone(e164: string | null): { callingCode: string; national: string } | null {
  if (!e164) return null;
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return null;
  return { callingCode: parsed.countryCallingCode, national: parsed.nationalNumber };
}

// The host of a website, lower-cased and without "www.". Sub-domains are kept on purpose:
// locations.brand.com and brand.com may be different businesses.
export function normalizeDomain(raw: unknown): string | null {
  const text = cleanText(raw);
  if (!text) return null;
  const first = text.split(/[\s,;|]+/)[0] ?? "";
  if (!first || first.includes("@")) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(first) ? first : `https://${first}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    if (!host.includes(".") || !/^[a-z0-9.-]+$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

export function normalizeEmail(raw: unknown): string | null {
  const text = cleanText(raw);
  if (!text) return null;
  const match = text.toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return match ? match[0] : null;
}

const NAME_SUFFIXES = new Set(["llc", "inc", "ltd", "co", "corp", "corporation", "company", "pllc", "pc", "lp", "llp", "the"]);

function keyPart(value: string | null): string {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// "Joe's Pizza, LLC" in "Dayton", "OH" -> "joes pizza|dayton|oh". Null unless both a name and a
// city are present: a name alone is far too weak to call two leads the same.
export function nameCityKey(name: string | null, city: string | null, region: string | null): string | null {
  const nameKey = keyPart(name?.replace(/['’`]/g, "") ?? null)
    .split(" ")
    .filter((word) => word && !NAME_SUFFIXES.has(word))
    .join(" ");
  const cityKey = keyPart(city);
  if (!nameKey || !cityKey) return null;
  return `${nameKey}|${cityKey}|${keyPart(region)}`;
}

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT",
  nebraska: "NE", nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT",
  vermont: "VT", virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
  "puerto rico": "PR",
};

const isUs = (country: string | null) => /^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i.test((country ?? "").trim());

// A state as its two-letter code. A two-letter value is upper-cased; a US state written out
// ("California") becomes its code when the lead is in the US. Anything else is left as it is.
const US_STATE_CODES = new Set(Object.values(US_STATES));
/** True for a US state written as its two letters ("OH") or its name ("Ohio"). */
export function isUsState(value: string): boolean {
  const text = value.replace(/\./g, "").replace(/\s+/g, " ").trim();
  return US_STATE_CODES.has(text.toUpperCase()) || text.toLowerCase() in US_STATES;
}

export function usStateCode(region: string | null, country: string | null): string | null {
  if (!region) return null;
  if (/^[A-Za-z]{2}$/.test(region)) return region.toUpperCase();
  if (!isUs(country)) return region;
  return US_STATES[region.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim()] ?? region;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The street part of a full address. "907 Dell Ave, Campbell, CA 95008" with city "Campbell"
// gives "907 Dell Ave". The tail is cut only when it is the lead's own city followed by nothing
// but its state, ZIP and country; an address that does not end that way is left whole.
export function streetOnly(
  address: string | null,
  city: string | null,
  regions: (string | null)[],
  postalCode: string | null,
): string | null {
  if (!address || !city) return address;
  const states = [...new Set(regions.filter((value): value is string => Boolean(value)))].map(escapeRegex);
  const state = states.length ? `(?:[\\s,]+(?:${states.join("|")}))?` : "";
  // The ZIP is the lead's own, or any US ZIP: Google writes ZIP+4 with or without the hyphen ("070872425").
  const zips = [postalCode ? escapeRegex(postalCode) : null, "\\d{5}"].filter(Boolean).join("|");
  const zip = `(?:[\\s,]+(?:${zips})(?:-?\\d{4})?)?`;
  const tail = new RegExp(`(?:^|\\s*,)\\s*${escapeRegex(city)}${state}${zip}(?:[\\s,]+(?:USA?|United States(?: of America)?))?\\s*$`, "i");
  const street = address.replace(tail, "").trim();
  // "Redwood City, CA 94063" has no street at all: better blank than the city in the street field.
  return street.length > 0 ? street : null;
}

// The US ZIP an address ends with, for rows whose postal code cell is empty.
// "3130 Summit Ave, Union City, NJ 070872425" gives "07087-2425".
export function zipFromAddress(address: string | null): string | null {
  const match = address?.match(/[A-Za-z][\s,]+(\d{5})(?:-?(\d{4}))?(?:[\s,]+(?:USA?|United States(?: of America)?))?\s*$/i);
  if (!match) return null;
  return match[2] ? `${match[1]}-${match[2]}` : match[1]!;
}
