-- Asked for on 4 Dec 2026: enrichment runs go back to the low cost of the runs before Google
-- reviews were read (about $0.006 a lead instead of $0.03). The setting stays in Settings.
UPDATE settings SET value = '0'::jsonb, updated_at = now() WHERE key = 'enrichReviewsPerLead';
