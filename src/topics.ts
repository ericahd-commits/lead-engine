// The category check: are the leads of a scrape the kind of business the scrape was looking for?
// Asked for by Ericah on 3 Dec 2026 for the beauty scrapes: confirm the final, enriched leads
// are beauty related, and put the ones that are not into a separate file.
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
// service, Beautician, Make-up artist, Sauna, Plastic surgery clinic. Not beauty there: Wellness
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
//   wellness       Chiropractor, Acupuncture, Wellness center, Holistic / Naturopathic / Alternative
//                  medicine, Weight loss service, IV therapy, Medical / Health spa, Massage
//   home services  HVAC contractor, Air conditioning contractor / repair, Heating contractor,
//                  Plumber, Air duct and dryer vent cleaning, Furnace repair (not suppliers)
//   imaging        Medical diagnostic imaging center, X-ray lab, MRI center, Radiologist,
//                  Mammography service, Diagnostic center
// A plain "Medical clinic", "Community center" or "Contractor" counts for none of them unless
// the business name says otherwise.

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

// Beauty comes first: a category two industries share (Massage therapist, Medical spa) is shown
// as beauty when leads are sorted by industry. A scrape is still judged against its own industry.
export const TOPICS: Topic[] = [
  {
    key: "beauty",
    label: "beauty",
    name: "Beauty",
    scrapes: /beauty|salon|barber|\bhair\b|\bnails?\b|lash|brow|skin ?care|aesthetic|esthetic|med(ical)? ?spa|\bspa\b|massage|tanning|waxing|make-?up/i,
    categories:
      /beaut|salon|\bhair|barber|\bnails?\b|lash|brow|make-?up|skin ?care|facial|esthetic|aesthetic|wax|\bspa\b|massage|tanning|dermatolog|cosmet|electrolysis|sauna|reflexolog|tattoo removal|airbrush|plastic surg|microblad|manicur|pedicur|threading/i,
    never: /suppl(y|ier)|cosmetics store|beauty school|trade school|cosmetics industry|hot tub/i,
  },
  {
    key: "fitness",
    label: "fitness",
    name: "Fitness",
    scrapes: /fitness|\bgym|personal train|yoga|pilates|\bbarre\b|dance|martial|gymnastic|boxing|crossfit/i,
    categories:
      /\bgym|fitness|personal trainer|yoga|pilates|\bbarre\b|dance|ballet|martial art|karate|taekwondo|judo|jiu|boxing|muay thai|kickbox|self defense|gymnastic|indoor cycling|rock climbing|boot camp|salsa|athletic club|sports club|aerial sports|parkour|body shaping|crossfit|swim/i,
    never: /store|\bshop\b|wholesaler|supplier|night club|dance club|dance hall|playground/i,
  },
  {
    key: "pets",
    label: "pet care",
    name: "Pet care",
    scrapes: /\bpets?\b|\bvets?\b|veterin|animal|\bdogs?\b/i,
    categories: /veterinar|animal hospital|\bpets?\b|\bdogs?\b|\bcats?\b|cattery|kennel|groom|horse boarding/i,
    never: /store|shelter|organization|breeder|cremation|control service|\bpark\b/i,
  },
  {
    key: "wellness",
    label: "wellness",
    name: "Wellness",
    scrapes: /chiropract|recovery|wellness|holistic|weight ?loss|acupunct|physical therap/i,
    categories:
      /chiropract|wellness|holistic|acupunct|naturopath|alternative medicine|homeopath|reiki|weight loss|iv therapy|medical spa|health spa|massage|physical therap|sports medicine|pain management|nutritionist|sauna|\bspa\b|men's health|meditation|hypnotherap|cryotherap|bariatric/i,
    never: /store|\bshop\b|supplier/i,
  },
  {
    key: "home",
    label: "home services",
    name: "Home services",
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
 * The industry a lead belongs to, whatever scrape it came from: the first one its category (or,
 * failing that, its name) says. Null: none of them, or no category at all.
 */
export function industryOf(lead: { categories: (string | null | undefined)[]; name: string | null | undefined }): Topic | null {
  return TOPICS.find((topic) => judgeTopic(topic, { categories: lead.categories, name: null }) === "on") ?? TOPICS.find((topic) => judgeTopic(topic, lead) === "on") ?? null;
}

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
