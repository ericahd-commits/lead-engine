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
//
// 24 Dec 2026, the dialer team's review of the VICIdial list "Fitness Test Erica" (999931): 1,198
// of its leads were not a fit and 67 were chains. What they asked to be kept out is NOT_A_FIT
// below (kinds of places no list takes), the new words in the fitness "never" (medical and
// therapy places are not gyms), and the chains, which are brands (migration 0021). Two things let
// such leads in and were changed with it: the scraped category was still read when Google's own
// said something else, and a name with "fitness" or "gym" in it rescued a recreation centre or a
// YMCA. Swimming and "Sports club" counted as fitness until then.
// The same day Ericah added: an enriched lead Google gave no category for is not a fit. That is a
// lead Google did not find, one it returned a different business for, and a listing with no
// category. Its scraped category and its name no longer place it (the "enriched" flag below).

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
      /\bgym|fitness|personal trainer|yoga|pilates|\bbarre\b|\bdanc(e|ing)|ballet|martial art|karate|taekwondo|judo|jiu|boxing|muay thai|kickbox|self defense|gymnastic|indoor cycling|rock climbing|boot camp|salsa|athletic club|aerial sports|parkour|body shaping|crossfit|climbing gym/i,
    // Therapy and medical places are wellness or nothing, whatever their name says ("Peak Fitness Rehab").
    never: /store|\bshop\b|wholesaler|supplier|night club|dance club|dance hall|playground|physical therap|chiropract|medical|clinic|doctor|physician|hospital|rehabilitation/i,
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

// Kinds of places no list takes, by the category (24 Dec 2026, see the top of this file): public
// and community places, schools, the military, nonprofits, family entertainment, sports venues,
// pools and swim schools, firearms, stores and restaurants, hospitals. A lead filed under one of
// these belongs to no industry, and its name does not rescue it.
const NOT_A_FIT = new RegExp(
  [
    "\\brecreation\\b|community cent(er|re)|senior (citizen )?cent(er|re)|civic cent(er|re)|\\bparks?\\b|government|city hall",
    "amusement|trampoline|playground|indoor play|play ?cent(er|re)|family entertainment|entertainment cent(er|re)",
    "sports complex|stadium|\\barena\\b|athletic field|aquatic|swimming|\\bswim\\b|water park|skating|ice rink|hockey|bowling|\\bgolf|tennis|pickleball|racquetball|country club",
    "^school$|(elementary|primary|middle|high|secondary|charter|private|public|preparatory|boarding|vocational|trade|nursery|montessori)[ -]school|preschool|school district|kindergarten|university|college|educational institution",
    "military|\\barmy\\b|air force|\\bnav(y|al)\\b|non-?profit|charit|youth (organi[sz]ation|cent(er|re)|club)",
    "firearm|\\bguns?\\b|shooting|ammunition",
    "\\bstores?\\b|bicycle|sporting goods|restaurant|(?<!animal |veterinary |pet )hospital",
  ].join("|"),
  "i",
);

// The same by the name, for a place Google files under "Gym" or "Fitness center" all the same.
// Only words that name an institution: "University Barbers" and "College Park Yoga" are businesses.
const NOT_A_FIT_NAME =
  /\by[mw]ca\b|\bjcc\b|jewish community|boys (and|&|n) girls club|parks? (and|&) rec|\brec(reation)? (cent(er|re)|department|district|complex)|community (cent(er|re)|college)|senior (cent(er|re)|citizens)|aquatics? cent(er|re)|swim (school|club|team|academy)|swimming (school|pool|lessons)|trampoline park|shooting range|\bgun (range|club|shop|store)|firearms|university of|state university|campus rec|(high|middle|elementary) school|school district|(air force|army|naval|military|joint) base/i;

/**
 * A lead as it is sorted. categories: Google's own first, then the scraped one. enriched: an
 * enrichment run looked the lead up, so only Google's category (the first) counts for it.
 */
export type SortedLead = { categories: (string | null | undefined)[]; name: string | null | undefined; enriched?: boolean | null };

export const NO_GOOGLE_CATEGORY = "It was enriched and Google gave no category for it";

/** Whether a lead was enriched and Google gave no category for it: such a lead fits no industry. */
export const noGoogleCategory = (lead: SortedLead) => Boolean(lead.enriched) && known(lead.categories[0]) === "";

/**
 * Why a lead is a kind of place no list takes, in words for the Not eligible page. Null: it is
 * not one. Judged by its first category (Google's own when enrichment read one), then its name.
 */
export function notAFit(lead: SortedLead): string | null {
  if (noGoogleCategory(lead)) return NO_GOOGLE_CATEGORY;
  const category = deciding(lead.categories);
  if (category && NOT_A_FIT.test(category)) return `Not a kind of place the lists take: ${category}`;
  const word = known(lead.name).match(NOT_A_FIT_NAME)?.[0];
  return word ? `Its name says it is not a business for the lists ("${word.trim()}")` : null;
}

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
 * The industry a lead belongs to, whatever scrape it came from. Its first category decides: the
 * one Google gave when the lead was enriched, and the scraped one only for a lead that was never
 * enriched (until 24 Dec 2026 the scraped one was read as well, so a lead Google files under
 * "Recreation center" was still fitness when its scraped row said "Gym"). Then its name. Null:
 * none of them, no category at all, an enriched lead Google gave no category for, or a kind of
 * place no list takes.
 */
export function industryOf(lead: SortedLead): Topic | null {
  if (notAFit(lead)) return null;
  const category = deciding(lead.categories);
  if (!category) return null;
  return (
    TOPICS.find((item) => judgeTopic(item, { categories: [category], name: null }) === "on") ??
    TOPICS.find((topic) => judgeTopic(topic, { categories: [category], name: lead.name }) === "on") ??
    null
  );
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
 * The group a lead is exported in, when it is not of an approved brand. A lead that was never
 * enriched and has no category anywhere goes with the industry its scrape was looking for, since
 * nothing says otherwise. An enriched lead Google gave no category for goes with none.
 */
export function groupOf(lead: SortedLead & { source: string | null | undefined }): GroupKey {
  if (notAFit(lead)) return "other";
  const industry = industryOf(lead) ?? (hasCategory(lead.categories) ? null : (TOPICS.find((topic) => topic.categories.test(known(lead.name))) ?? topicFor(lead.source)));
  return (industry?.key as GroupKey | undefined) ?? "other";
}

/** Whether a lead has any category at all. */
export const hasCategory = (categories: (string | null | undefined)[]) => categories.some((category) => known(category) !== "");

const known = (value: string | null | undefined) => (value && !/^(null|undefined|none|n\/a)$/i.test(value.trim()) ? value.trim() : "");

// The category a lead is sorted by: the first one it has.
const deciding = (categories: (string | null | undefined)[]) => categories.map(known).find(Boolean) ?? "";

/**
 * "on": a category (or, failing that, the name) says it is that kind of business.
 * "off": it has a category and nothing says so. "unknown": no category at all, so it cannot be
 * told and the lead is left where it is.
 */
export function judgeTopic(topic: Topic, lead: SortedLead): TopicVerdict {
  const categories = lead.categories.map(known).filter(Boolean);
  if (notAFit(lead)) return "off";
  if (categories.some((category) => topic.categories.test(category) && !topic.never.test(category))) return "on";
  if (categories.length === 0) return "unknown";
  // Something that sells or teaches is not rescued by its name ("Sally Beauty Supply").
  if (categories.some((category) => topic.never.test(category))) return "off";
  return topic.categories.test(known(lead.name)) ? "on" : "off";
}
