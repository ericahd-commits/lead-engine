// The category check: are the leads of a scrape the kind of business the scrape was looking for?
// Asked for by Ericah on 3 Dec 2026 for the beauty scrapes: confirm the final, enriched leads
// are beauty related, and put the ones that are not into a separate file. Since 16 Dec 2026 an
// export is split into one batch per industry instead (groupOf, at the end of this file), and the
// fit with the scrape is only shown on the Enrich page, before money is spent.
//
// A scrape is checked when its name says what it was looking for (TOPICS[].scrapes). Since
// 4 Dec 2026 (Ericah: "we work with a lot of categories") every industry the team scrapes is
// described, not only beauty: beauty, fitness, pet care, wellness, home services and medical
// imaging. A scrape whose name says none of them (a mixed file) is not checked.
// A lead is judged by its Google category: the one enrichment read from Google when there is
// one, and the one in the scraped file. The business name is a second chance, because Google
// files many med spas and lash studios under "Medical clinic" or "Wellness center".
//
// The words come from the categories actually in the eight beauty scrapes of the live Octoparse
// account on 3 Dec 2026 (13,248 rows, 91 different categories). Counted as beauty there:
// Beauty salon, Medical spa, Hair salon, Massage spa, Nail salon, Barber shop, Massage therapist,
// Permanent make-up clinic, Spa, Day spa, Skin care clinic, Tanning salon, Facial spa, Eyelash
// salon, Dermatologist, Waxing / laser / electrolysis hair removal, Eyebrow bar, Esthetics
// service, Beautician, Make-up artist, Sauna, Plastic surgery clinic. Since 16 Dec 2026 massage,
// spas and saunas count as wellness instead, the way Alonso split EricahTestList2 into VICIdial
// lists; medical spas stay beauty. Not beauty there: Wellness
// center, Medical clinic, IV therapy service, Gym, Chiropractor, Weight loss service, Hotel,
// Doctor, Tattoo shop, and the stray ones (Dessert shop, Sports bar, Psychic).
//
// The other industries were written the same way on 4 Dec 2026, from the categories in 24 of the
// account's other scrapes (about 30,000 rows). What each scrape mostly holds, and so counts:
//   fitness        Gym, Fitness center, Personal trainer, Yoga / Pilates studio, Dance / Ballet
//                  school, Martial arts school, Boxing gym, Gymnastics center, Indoor cycling,
//                  Rock climbing gym, Physical fitness program
//   pet care       Veterinarian, Animal hospital, Pet groomer, Pet boarding, Dog trainer, Dog day
//                  care, Kennel, Pet sitter (not pet stores, shelters or breeders)
//   wellness       Chiropractor, Acupuncture, Wellness center, Naturopathic / Alternative medicine,
//                  Nutritionist, Weight loss service, IV therapy, Massage, Spa, Day spa
//   home services  HVAC contractor, Air conditioning contractor / repair, Heating contractor,
//                  Plumber, Air duct and dryer vent cleaning, Furnace repair (not suppliers)
//   imaging        Medical diagnostic imaging center, X-ray lab, MRI center, Radiologist,
//                  Mammography service, Diagnostic center
// A plain "Medical clinic", "Community center" or "Contractor" counts for none of them unless
// the business name says otherwise. Holistic and Reiki businesses count for none: they are held
// before this matters (filters.ts).

export type Topic = {
  key: string;
  // Used in sentences: "12 leads are not <label> related".
  label: string;
  // On a chip or in a column: "Beauty".
  name: string;
  scrapes: RegExp;
  categories: RegExp;
  // Categories that hold one of the words above but sell things or teach, not a service.
  never: RegExp;
};

// Beauty comes first: a category two industries share is shown as beauty when leads are sorted by
// industry. A scrape is still judged against its own industry.
export const TOPICS: Topic[] = [
  {
    key: "beauty",
    label: "beauty",
    name: "Beauty",
    scrapes: /beauty|salon|barber|\bhair\b|\bnails?\b|lash|brow|skin ?care|aesthetic|esthetic|med(ical)? ?spa|tanning|waxing|make-?up/i,
    categories:
      /beaut|salon|\bhair|barber|\bnails?\b|\b(eye)?lash(es)?\b|\b(eye)?brows?\b|make-?up|skin ?care|\bfacial|\ba?esthetic|\bwax|med(ical|i)?[ -]?spa\b|\blaser hair|tanning|dermatolog|cosmet|electrolysis|tattoo removal|airbrush|plastic surg|microblad|manicur|pedicur|threading/i,
    never: /suppl(y|ier)|cosmetics store|beauty school|trade school|cosmetics industry|hot tub|dentist|dental|\bpets?\b|\bdogs?\b/i,
  },
  {
    key: "fitness",
    label: "fitness",
    name: "Fitness",
    scrapes: /fitness|\bgym|personal train|yoga|pilates|\bbarre\b|dance|martial|gymnastic|boxing|crossfit/i,
    categories:
      /\bgym|fitness|personal trainer|yoga|pilates|\bbarre\b|\bdanc(e|ing)|ballet|martial art|karate|taekwondo|judo|jiu|boxing|muay thai|kickbox|self defense|gymnastic|indoor cycling|rock climbing|boot camp|salsa|athletic club|sports club|aerial sports|parkour|body shaping|crossfit|climbing gym|swim(ming)? (school|club|instructor|lessons?|class(es)?)|^swimming pool$/i,
    never: /store|\bshop\b|wholesaler|supplier|night club|dance club|dance hall|playground/i,
  },
  {
    key: "pets",
    label: "pet care",
    name: "Pet care",
    scrapes: /\bpets?\b|\bvets?\b|veterin|animal|\bdogs?\b/i,
    categories: /veterinar|\bvets?\b|animal hospital|\bpets?\b|\bdogs?\b|\bcats?\b|cattery|kennel|groom|horse boarding/i,
    never: /store|shelter|organization|breeder|cremation|control service|\bpark\b/i,
  },
  {
    key: "wellness",
    label: "wellness",
    name: "Wellness",
    scrapes: /chiropract|recovery|wellness|holistic|weight ?loss|acupunct|physical therap|massage|\bspa\b/i,
    categories:
      /chiropract|wellness|acupunct|acupress|chinese medicine|naturopath|alternative medicine|homeopath|weight loss|iv therapy|massage|reflexolog|physical therap|sports medicine|pain management|nutrition|dietitian|sauna|\bspas?\b|men's health|meditation|hypnotherap|cryotherap|bariatric/i,
    // "Medical spa" holds the word spa but is beauty.
    never: /store|\bshop\b|supplier|med(ical|i)?[ -]?spa\b|hot tub|swimming pool|pool clean/i,
  },
  {
    key: "home",
    label: "plumbing and HVAC",
    name: "Plumbing HVAC",
    scrapes: /hvac|plumb|heating|air ?condition/i,
    categories: /hvac|air condition|heating contractor|furnace|plumb|air duct|dryer vent|drainage|water heater|heat pump|mechanical contractor/i,
    never: /supplier|store|wholesaler|\bauto\b|cold storage|cooling plant/i,
  },
  {
    key: "imaging",
    label: "medical imaging",
    name: "Medical imaging",
    scrapes: /imaging|radiolog|\bmri\b|x-?ray/i,
    categories: /imaging|x-ray|radiolog|\bmri\b|mammograph|diagnostic center|ultrasound|ct scan/i,
    never: /dental radiology/i,
  },
];

/** What a scrape was looking for, read from its name. Null: this scrape is not checked. */
export function topicFor(sourceName: string | null | undefined): Topic | null {
  if (!sourceName) return null;
  return TOPICS.find((topic) => topic.scrapes.test(sourceName)) ?? null;
}

/** A topic by its key, for a choice made on a page ("only the beauty leads"). Null: no such topic. */
export function topicByKey(key: string | null | undefined): Topic | null {
  return TOPICS.find((topic) => topic.key === key) ?? null;
}

export type TopicVerdict = "on" | "off" | "unknown";

/**
 * The industry a lead belongs to, whatever scrape it came from. Its categories are read in the
 * order given (Google's own first), then its name. Null: none of them, or no category at all.
 */
export function industryOf(lead: { categories: (string | null | undefined)[]; name: string | null | undefined }): Topic | null {
  for (const category of lead.categories) {
    const topic = TOPICS.find((item) => judgeTopic(item, { categories: [category], name: null }) === "on");
    if (topic) return topic;
  }
  return TOPICS.find((topic) => judgeTopic(topic, lead) === "on") ?? null;
}

// ---- The groups an export is split into (Alonso's VICIdial lists, 16 Dec 2026) ----
// Each is a batch of its own, so each can be loaded into its own list. Pet care and medical
// imaging have no list in his review; they get batches of their own rather than being mixed in.

export type GroupKey = "brand" | "fitness" | "wellness" | "beauty" | "home" | "pets" | "imaging" | "other";
export const GROUPS: { key: GroupKey; name: string }[] = [
  { key: "brand", name: "Franchise and corporate" },
  { key: "fitness", name: "Fitness" },
  { key: "wellness", name: "Wellness" },
  { key: "beauty", name: "Beauty" },
  { key: "home", name: "Plumbing HVAC" },
  { key: "pets", name: "Pet care" },
  { key: "imaging", name: "Medical imaging" },
  { key: "other", name: "Other" },
];

/**
 * The group a lead is exported in, when it is not of an approved brand. A lead with no category
 * anywhere goes with the industry its scrape was looking for, since nothing says otherwise.
 */
export function groupOf(lead: { categories: (string | null | undefined)[]; name: string | null | undefined; source: string | null | undefined }): GroupKey {
  const industry = industryOf(lead) ?? (hasCategory(lead.categories) ? null : (TOPICS.find((topic) => topic.categories.test(known(lead.name))) ?? topicFor(lead.source)));
  return (industry?.key as GroupKey | undefined) ?? "other";
}

/** Whether a lead has any category at all. */
export const hasCategory = (categories: (string | null | undefined)[]) => categories.some((category) => known(category) !== "");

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
