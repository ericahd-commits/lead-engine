-- The chains the dialer team took out of the VICIdial list "Fitness Test Erica" (999931) on
-- 24 Dec 2026, added to the brand list so their leads are held before they reach a batch.
-- The gym chains wait for an admin's decision like every other brand (approved, they go into the
-- "Franchise and corporate" batch). The trampoline and play centres are not wanted at all.
-- A brand an admin already added under the same name is left as it is.
INSERT INTO brands (name, kind, names, sites, decision)
SELECT v.name, v.kind, v.names, v.sites, v.decision
  FROM (VALUES
    ('KidStrong', 'franchise', E'kidstrong\nkid strong', 'kidstrong.com', 'undecided'),
    ('Burn Boot Camp', 'franchise', E'burn boot camp\nburn bootcamp', 'burnbootcamp.com', 'undecided'),
    ('GoodLife Fitness', 'corporate', E'goodlife fitness\ngood life fitness', 'goodlifefitness.com', 'undecided'),
    ('Oxygen Yoga & Fitness', 'franchise', 'oxygen yoga', 'oxygenyogaandfitness.com', 'undecided'),
    ('30 Minute Hit', 'franchise', E'30 minute hit\n30 min hit', '30minutehit.com', 'undecided'),
    -- "Curves" alone is in the names of unrelated studios, so only the whole name counts.
    ('Curves', 'franchise', E'=curves\ncurves for women\ncurves gym', 'curves.com', 'undecided'),
    ('9Round', 'franchise', E'9round\n9 round', '9round.com', 'undecided'),
    ('PureGym', 'corporate', 'puregym', 'puregym.com', 'undecided'),
    ('Retro Fitness', 'franchise', 'retro fitness', 'retrofitness.com', 'undecided'),
    ('Urban Air Adventure Park', 'franchise', E'urban air trampoline\nurban air adventure', 'urbanair.com', 'never'),
    ('Sky Zone', 'franchise', E'sky zone\nskyzone', 'skyzone.com', 'never'),
    ('Kids Empire', 'franchise', 'kids empire', 'kidsempire.com', 'never'),
    ('We Rock the Spectrum', 'franchise', 'we rock the spectrum', 'werockthespectrum.com', 'never'),
    ('Slick City Action Park', 'franchise', 'slick city', 'slickcity.com', 'never'),
    ('Big Air Trampoline Park', 'franchise', E'big air trampoline\n=big air', 'bigairusa.com', 'never')
  ) AS v(name, kind, names, sites, decision)
 WHERE NOT EXISTS (SELECT 1 FROM brands b WHERE lower(b.name) = lower(v.name));
