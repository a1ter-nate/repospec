-- @id: sql:bidirectional-domain-coupling
-- @name: Two Business Domains Depend on Each Other Both Ways
-- @rung: R1
-- @severity: warn
-- @statement: Two separate business domains both import each other at runtime, forming a two-way dependency loop between features.
-- @why: When two domains depend on each other both ways, they can no longer evolve, deploy, or be tested independently — a small edit in one domain often breaks the other.
-- @fix: Extract the shared types into a neutral foundation module or make one domain call the other through a single one-way interface or event.
-- @benefit: Restores clear ownership boundaries so each domain can change and ship safely without cascading surprises.
-- @source: Evans (2003) — Domain-Driven Design (Bounded Contexts & Context Mapping) | https://www.domainlanguage.com/ddd/
-- @source: Baldwin & Clark (2000) — Design Rules: The Power of Modularity | https://mitpress.mit.edu/9780262024662/design-rules/
-- @applicability: SELECT CASE WHEN (SELECT COUNT(DISTINCT domain_area) FROM v_prod_files WHERE domain_area IS NOT NULL) < 2 THEN 'Fewer than 2 business domains indexed' ELSE NULL END
WITH domain_imports AS (
  SELECT from_file, to_file, from_domain, to_domain, line
  FROM v_prod_imports
  WHERE from_domain IS NOT NULL
    AND to_domain IS NOT NULL
),
cross_imports AS (
  SELECT from_file, to_file, from_domain, to_domain, line
  FROM domain_imports
  WHERE from_domain != to_domain
),
cross_fan_out AS (
  SELECT from_file, COUNT(*) AS cross_out
  FROM cross_imports
  GROUP BY from_file
),
unit_rel_files AS (
  SELECT
    f.file,
    CASE WHEN COALESCE(u.dir, '.') IN ('.', '') THEN f.file ELSE SUBSTR(f.file, LENGTH(u.dir) + 2) END AS unit_rel
  FROM v_prod_files f
  LEFT JOIN units u ON u.name = f.unit
),
root_folder_files AS (
  SELECT file, unit_rel AS rel FROM unit_rel_files
  UNION ALL
  SELECT file, SUBSTR(unit_rel, INSTR(unit_rel, '/') + 1) AS rel
  FROM unit_rel_files
  WHERE SUBSTR(unit_rel, 1, INSTR(unit_rel, '/')) IN ('src/', 'functions/', 'app/', 'lib/')
),
infra_files AS (
  SELECT f.file
  FROM v_prod_files f
  WHERE f.domain_area IN ('helper', 'infra', 'logging', 'observability', 'telemetry', 'tracing')
  UNION
  SELECT r.file
  FROM root_folder_files r
  WHERE INSTR(r.rel, '/') > 0
    AND INSTR(SUBSTR(r.rel, INSTR(r.rel, '/') + 1), '/') = 0
    AND LOWER(SUBSTR(r.rel, 1, INSTR(r.rel, '/') - 1)) IN (
      'util', 'utils', 'helpers', 'shared', 'common', 'lib', 'infra', 'telemetry', 'tracing', 'observability', 'logging'
    )
),
shared_leaves AS (
  SELECT ci.to_file
  FROM cross_imports ci
  JOIN infra_files i ON i.file = ci.to_file
  LEFT JOIN cross_fan_out o ON o.from_file = ci.to_file
  WHERE COALESCE(o.cross_out, 0) = 0
  GROUP BY ci.to_file
  HAVING COUNT(DISTINCT ci.from_domain) >= 3
),
pairs AS (
  SELECT ci.from_domain, ci.to_domain, COUNT(*) AS cnt, MIN(ci.from_file) AS sample_file, MIN(ci.line) AS sample_line
  FROM cross_imports ci
  WHERE ci.to_file NOT IN (SELECT to_file FROM shared_leaves)
  GROUP BY ci.from_domain, ci.to_domain
)
SELECT
  a.from_domain || ' <-> ' || a.to_domain AS subject,
  a.from_domain || ' <-> ' || a.to_domain || ' mutually import each other (' || a.cnt || ' / ' || b.cnt || ' runtime imports)' AS detail,
  a.sample_file AS file,
  a.sample_line AS line,
  'arch:domain:' || a.from_domain AS target_node_id,
  'arch:domain:' || a.from_domain AS edge_from_id,
  'arch:domain:' || a.to_domain AS edge_to_id,
  'imports_domain' AS edge_kind
FROM pairs a
JOIN pairs b ON a.from_domain = b.to_domain AND a.to_domain = b.from_domain
WHERE a.from_domain < a.to_domain
  AND a.cnt >= 2
  AND b.cnt >= 2
ORDER BY (a.cnt + b.cnt) DESC, subject ASC;
