// The category check: are the leads of a scrape the kind of business the scrape was looking for?
// Asked for by Ericah on 3 Dec 2026 for the beauty scrapes: confirm the final, enriched leads
// are beauty related, and put the ones that are not into a separate file.
//
// A scrape is checked when its name says what it was looking for (TOPICS[].scrapes). So far only
// beauty is described; a scrape for anything else (vets, HVAC, gyms) is not checked at all.
// A lead is judged by its Google category: the one enrichment read from Google when there is
// one, and the one in the scraped file. The business name is a second chance, because Google
// files many med spas and lash studios under "Medical clinic" or "Wellness center".
//
// The words come from the categories actually in the eight beauty scrapes of the live Octoparse
// account on 3 Dec 2026 (13,248 rows, 91 different categories). Counted as beauty there:
// Beauty salon, Medical spa, Hair salon, Massage spa, Nail salon, Barber shop, Massage therapist,
// Permanent make-up clinic, Spa, Day spa, Skin care clinic, Tanning salon, Facial spa, Eyelash
// salon, Dermatologist, Waxing / laser / electrolysis hair removal, Eyebrow bar, Esthetics
// service, Beautician, Make-up artist, Sauna, Plastic surgery clinic. Not beauty there: Wellness
// center, Medical clinic, IV therapy service, Gym, Chiropractor, Weight loss service, Hotel,
// Doctor, Tattoo shop, and the stray ones (Dessert shop, Sports bar, Psychic).

export type Topic = {
  key: string;
  // Used in sentences: "12 leads are not <label> related".
  label: string;
  scrapes: RegExp;
  categories: RegExp;
  // Categories that hold one of the words above but sell things or teach, not a service.
  never: RegExp;
};

const TOPICS: Topic[] = [
  {
    key: "beauty",
    label: "beauty",
    scrapes: /beauty|salon|barber|\bhair\b|\bnails?\b|lash|brow|skin ?care|aesthetic|esthetic|med(ical)? ?spa|\bspa\b|massage|tanning|waxing|make-?up/i,
    categories:
      /beaut|salon|\bhair|barber|\bnails?\b|lash|brow|make-?up|skin ?care|facial|esthetic|aesthetic|wax|\bspa\b|massage|tanning|dermatolog|cosmet|electrolysis|sauna|reflexolog|tattoo removal|airbrush|plastic surg|microblad|manicur|pedicur|threading/i,
    never: /suppl(y|ier)|cosmetics store|beauty school|trade school|cosmetics industry|hot tub/i,
  },
];

/** What a scrape was looking for, read from its name. Null: this scrape is not checked. */
export function topicFor(sourceName: string | null | undefined): Topic | null {
  if (!sourceName) return null;
  return TOPICS.find((topic) => topic.scrapes.test(sourceName)) ?? null;
}

// The kind of business the pipeline is after (the only one described so far). The Enrich page
// counts every waiting lead against it, whatever its scrape is called, so a mixed file says how
// many of its leads are that kind before any money is spent on them.
export const DEFAULT_TOPIC: Topic = TOPICS[0]!;

/** A topic by its key, for a choice made on a page ("only the beauty leads"). Null: no such topic. */
export function topicByKey(key: string | null | undefined): Topic | null {
  return TOPICS.find((topic) => topic.key === key) ?? null;
}

export type TopicVerdict = "on" | "off" | "unknown";

const known = (value: string | null | undefined) => (value && !/^(null|undefined|none|n\/a)$/i.test(value.trim()) ? value.trim() : "");

/**
 * "on": a category (or, failing that, the name) says it is that kind of business.
 * "off": it has a category and nothing says so. "unknown": no category at all, so it cannot be
 * told and the lead is left where it is.
 */
export function judgeTopic(topic: Topic, lead: { categories: (string | null | undefined)[]; name: string | null | undefined }): TopicVerdict {
  const categories = lead.categories.map(known).filter(Boolean);
  if (categories.some((category) => topic.categories.test(category) && !topic.never.test(category))) return "on";
  if (categories.length === 0) return "unknown";
  // Something that sells or teaches is not rescued by its name ("Sally Beauty Supply").
  if (categories.some((category) => topic.never.test(category))) return "off";
  return topic.categories.test(known(lead.name)) ? "on" : "off";
}
