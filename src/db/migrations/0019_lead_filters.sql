-- The lead filters (Alonso's review of EricahTestList2, confirmed by Ericah on 16 Dec 2026):
--   1. a lead that mentions holistic or Reiki is never worked;
--   2. a lead of a known franchise or corporate brand is held, before any money is spent on it,
--      until an admin approves the brand.
-- The words are in settings (blockedWords); the brands are rows here, so an admin can add one or
-- approve one without a new version of the app.
CREATE TABLE brands (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  -- The three groups of Alonso's list. "review": brands he marked for review, treated as corporate.
  kind TEXT NOT NULL CHECK (kind IN ('franchise', 'corporate', 'review')),
  -- Names to look for, one per line: found as whole words anywhere in the business name. A line
  -- that starts with = has to be the whole business name.
  names TEXT NOT NULL DEFAULT '',
  -- The brand's own website hosts, one per line. Catches a location with a name of its own.
  sites TEXT NOT NULL DEFAULT '',
  -- undecided and never both hold the leads; approved lets them through.
  decision TEXT NOT NULL DEFAULT 'undecided' CHECK (decision IN ('undecided', 'approved', 'never')),
  updated_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Why a filter holds the lead (its status is then "rejected"), and for which brand.
ALTER TABLE leads ADD COLUMN filter_hold TEXT CHECK (filter_hold IN ('word', 'brand'));
ALTER TABLE leads ADD COLUMN filter_brand INTEGER REFERENCES brands(id) ON DELETE SET NULL;
-- An admin said this one lead is not the brand it was taken for.
ALTER TABLE leads ADD COLUMN filter_ok BOOLEAN NOT NULL DEFAULT false;
-- The rules the lead was last judged by, so each pass only looks at leads that are new or whose rules changed.
ALTER TABLE leads ADD COLUMN filter_key TEXT;
CREATE INDEX leads_filter_brand_idx ON leads (filter_brand) WHERE filter_brand IS NOT NULL;

INSERT INTO brands (name, kind, names, sites) VALUES
  ('Planet Fitness', 'franchise', 'planet fitness', 'planetfitness.com'),
  ('HOTWORX', 'franchise', 'hotworx', 'hotworx.net'),
  ('Crunch Fitness', 'franchise', E'crunch fitness\n=crunch', 'crunch.com'),
  ('Floyd''s 99 Barbershop', 'franchise', E'floyds 99\nfloyds barbershop', 'floydsbarbershop.com'),
  ('Tutu School', 'franchise', 'tutu school', 'tutuschool.com'),
  ('Anytime Fitness', 'franchise', 'anytime fitness', 'anytimefitness.com'),
  ('My Gym', 'franchise', E'=my gym\nmy gym childrens fitness', 'mygym.com'),
  ('Gracie Barra', 'franchise', 'gracie barra', 'graciebarra.com'),
  ('Mr. Rooter Plumbing', 'franchise', E'mr rooter\nmister rooter', 'mrrooter.com'),
  ('Club Pilates', 'franchise', 'club pilates', 'clubpilates.com'),
  ('Benjamin Franklin Plumbing', 'franchise', E'benjamin franklin plumbing\nben franklin plumbing', 'benjaminfranklinplumbing.com'),
  ('The Little Gym', 'franchise', 'the little gym', 'thelittlegym.com'),
  ('Sport Clips', 'franchise', E'sport clips\nsports clips\nsportclips', 'sportclips.com'),
  ('Great Clips', 'franchise', 'great clips', 'greatclips.com'),
  ('DivaDance', 'franchise', E'divadance\ndiva dance', 'divadancecompany.com'),
  ('FS8', 'franchise', 'fs8', ''),
  ('Arthur Murray', 'franchise', 'arthur murray', 'arthurmurray.com'),
  ('F45 Training', 'franchise', 'f45', 'f45training.com'),
  ('Elase Medical Spa', 'franchise', E'elase medical spa\nelase medical spas', ''),
  ('Diesel Barbershop', 'franchise', 'diesel barbershop', 'dieselbarbershop.com'),
  ('1-Tom-Plumber', 'franchise', E'1 tom plumber\n1tomplumber', '1tomplumber.com'),
  ('Tune Up The Manly Salon', 'franchise', E'tune up the manly salon\ntune up manly salon', ''),
  ('The Gents Place', 'franchise', E'the gents place\ngents place', 'thegentsplace.com'),
  ('Snap Fitness', 'franchise', 'snap fitness', 'snapfitness.com'),
  ('Fred Astaire Dance Studios', 'franchise', 'fred astaire', 'fredastaire.com'),
  ('Fantastic Sams', 'franchise', 'fantastic sams', 'fantasticsams.com'),
  ('D1 Training', 'franchise', E'd1 training\nd1 sports training', 'd1training.com'),
  ('CKO Kickboxing', 'franchise', 'cko kickboxing', 'ckokickboxing.com'),
  ('BODYROK', 'franchise', 'bodyrok', 'bodyrok.com'),
  ('ATA Martial Arts', 'franchise', E'ata martial arts\nata taekwondo', 'atamartialarts.com'),
  ('bluefrog Plumbing + Drain', 'franchise', E'bluefrog plumbing\nblue frog plumbing', 'bluefrogplumbing.com'),
  ('The Camp Transformation Center', 'franchise', 'the camp transformation center', 'thecamptc.com'),
  ('Scissors & Scotch', 'franchise', 'scissors and scotch', 'scissorsscotch.com'),
  ('Orangetheory', 'franchise', E'orangetheory\norange theory fitness', 'orangetheory.com'),
  ('Knockouts Haircuts', 'franchise', E'knockouts haircuts\nknockouts haircuts for men', ''),
  ('Hand & Stone', 'franchise', 'hand and stone', 'handandstone.com'),
  ('Fit Body Boot Camp', 'franchise', E'fit body boot camp\nfit body bootcamp', 'fitbodybootcamp.com'),
  ('ETS Performance', 'franchise', 'ets performance', 'etsperformance.com'),
  ('BODY20', 'franchise', E'body20\nbody 20', 'body20.com'),
  ('Yoga Joint', 'franchise', 'yoga joint', 'yogajoint.com'),
  ('Workout Anytime', 'franchise', 'workout anytime', 'workoutanytime.com'),
  ('Perspire Sauna Studio', 'franchise', 'perspire sauna studio', 'perspiresaunastudio.com'),
  ('Mayweather Boxing + Fitness', 'franchise', E'mayweather boxing\nmayweather fitness', 'mayweather.fit'),
  ('Jazzercise', 'franchise', 'jazzercise', 'jazzercise.com'),
  ('JETSET Pilates', 'franchise', E'jetset pilates\njet set pilates', 'jetsetpilates.com'),
  ('Elements Massage', 'franchise', 'elements massage', 'elementsmassage.com'),
  ('LA Fitness / Esporta / Club Studio', 'corporate', E'la fitness\nesporta\nclub studio fitness\n=club studio', E'lafitness.com\nesportafitness.com\nclubstudiofitness.com'),
  ('Roto-Rooter', 'corporate', E'roto rooter\nrotorooter', 'rotorooter.com'),
  ('YouFit Gyms', 'corporate', E'youfit\nyou fit gyms', 'youfit.com'),
  ('24 Hour Fitness', 'corporate', '24 hour fitness', '24hourfitness.com'),
  ('SmartStyle', 'corporate', E'smartstyle\nsmart style hair', 'smartstyle.com'),
  ('Rooter Hero Plumbing', 'corporate', 'rooter hero', 'rooterhero.com'),
  ('City Sports Club', 'corporate', 'city sports club', 'citysportsfitness.com'),
  ('VASA Fitness', 'corporate', 'vasa fitness', 'vasafitness.com'),
  ('Movement Climbing Gyms', 'corporate', E'movement climbing\nmovement gyms', 'movementgyms.com'),
  ('Hair Cuttery', 'corporate', 'hair cuttery', 'haircuttery.com'),
  ('Chuze Fitness', 'corporate', 'chuze fitness', 'chuzefitness.com'),
  ('Central Rock Gym', 'corporate', 'central rock gym', 'centralrockgym.com'),
  ('[solidcore]', 'corporate', 'solidcore', 'solidcore.co'),
  ('Touchstone Climbing', 'corporate', 'touchstone climbing', 'touchstoneclimbing.com'),
  ('NakedMD', 'corporate', E'nakedmd\nnaked md', 'nakedmd.com'),
  ('Madison Reed Color Bar', 'corporate', 'madison reed', 'madison-reed.com'),
  ('EoS Fitness', 'corporate', 'eos fitness', 'eosfitness.com'),
  ('SoulCycle', 'corporate', E'soulcycle\nsoul cycle', 'soul-cycle.com'),
  ('SkinSpirit', 'corporate', E'skinspirit\nskin spirit', 'skinspirit.com'),
  ('Life Time', 'corporate', E'=life time\nlife time fitness\nlifetime fitness\nlife time athletic', E'lifetime.life\nlifetimefitness.com'),
  ('LaserAway', 'corporate', 'laseraway', 'laseraway.com'),
  ('JCPenney Salon', 'corporate', E'jcpenney\njc penney', E'jcpenney.com\njcp.com'),
  ('Drybar', 'corporate', E'=drybar\n=dry bar', E'drybar.com\ndrybarshops.com'),
  -- Two entries of his list are kinds of owner, not names. They catch nothing until names are given.
  ('Hospital or health-system owned locations', 'corporate', '', ''),
  ('YMCA', 'review', 'ymca', 'ymca.org'),
  ('Supercuts', 'review', 'supercuts', 'supercuts.com'),
  ('Gold''s Gym', 'review', 'golds gym', 'goldsgym.com'),
  ('The Perfect Workout', 'review', E'the perfect workout\n=perfect workout', 'theperfectworkout.com'),
  -- Salon suites rent rooms to independent stylists, who may link to the suite's site. By name only.
  ('Salons by JC', 'review', 'salons by jc', ''),
  ('Sola Salon Studios', 'review', E'sola salon\nsola salons', ''),
  ('Hydration Room', 'review', 'hydration room', 'hydrationroom.com'),
  ('Dermatology private-equity groups', 'review', '', ''),
  ('The Joint Chiropractic', 'review', E'the joint chiropractic\n=the joint', 'thejoint.com'),
  ('Salon Lofts', 'review', 'salon lofts', ''),
  ('Pure Barre', 'review', 'pure barre', 'purebarre.com'),
  ('Path Medical', 'review', '=path medical', 'pathmedical.com'),
  ('My Salon Suite', 'review', E'my salon suite\nmy salon suites', '');
