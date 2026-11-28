-- @id: sql:disjoint-caller-cohesion
-- @name: Grab-Bag File Serving Unrelated Callers
-- @rung: R1
-- @severity: warn
-- @statement: This file exports multiple unrelated functions or constants to four or more different callers that never share a single imported symbol.
-- @why: Grab-bag "utils" files quietly become magnets for unrelated code, causing unnecessary merge conflicts, bloated bundles, and unclear ownership.
-- @fix: Split this file into smaller, focused modules where each file groups only the functions used by the same feature or caller group.
-- @benefit: Each module becomes easier to name, navigate, test, and delete safely without dragging unrelated features along.
-- @source: Sarkar, Rama & Kak (2007) — API-Based and Information-Theoretic Metrics for Measuring the Quality of Software Modularization | https://ieeexplore.ieee.org/document/4023978
-- @source: Rich Hickey (2011) — Simple Made Easy | https://www.infoq.com/presentations/Simple-Made-Easy/
-- @applicability: SELECT CASE WHEN (SELECT COUNT(*) FROM symbol_imports) = 0 THEN 'No symbol-level import edges indexed' ELSE NULL END

WITH RECURSIVE modules AS (
  SELECT
    f.file,
    f.lines,
    f.exports_count,
    f.runtime_exports_count,
    SUBSTR(f.file, LENGTH(RTRIM(f.file, REPLACE(f.file, '/', ''))) + 1) AS base_cs,
    CASE WHEN COALESCE(u.dir, '.') IN ('.', '') THEN '' ELSE u.dir || '/' END AS unit_prefix
  FROM v_prod_files f
  LEFT JOIN units u ON u.name = f.unit
  WHERE f.is_barrel = 0
),
rooted AS (
  SELECT
    m.*,
    SUBSTR(m.file, LENGTH(m.unit_prefix) + 1) AS unit_rel,
    CASE WHEN INSTR(m.base_cs, '.') > 0 THEN SUBSTR(m.base_cs, 1, INSTR(m.base_cs, '.') - 1) ELSE m.base_cs END AS stem_cs
  FROM modules m
),
source_rooted AS (
  SELECT
    r.*,
    CASE
      WHEN r.unit_rel LIKE 'src/%' THEN 'src/'
      WHEN r.unit_rel LIKE 'functions/%' THEN 'functions/'
      WHEN r.unit_rel LIKE 'app/%' THEN 'app/'
      ELSE ''
    END AS source_root
  FROM rooted r
),
feature_walk AS (
  SELECT
    s.file,
    s.unit_prefix || s.source_root AS prefix,
    SUBSTR(s.unit_rel, LENGTH(s.source_root) + 1) AS rest
  FROM source_rooted s
  UNION ALL
  SELECT
    w.file,
    w.prefix || SUBSTR(w.rest, 1, INSTR(w.rest, '/')),
    SUBSTR(w.rest, INSTR(w.rest, '/') + 1)
  FROM feature_walk w
  WHERE INSTR(w.rest, '/') > 0
    AND (
      SUBSTR(w.rest, 1, INSTR(w.rest, '/') - 1) IN ('app', 'pages', 'routes')
      OR SUBSTR(w.rest, 1, INSTR(w.rest, '/') - 1) GLOB '(*)'
    )
),
feature_roots AS (
  SELECT
    w.file,
    w.prefix || CASE WHEN INSTR(w.rest, '/') > 0 THEN SUBSTR(w.rest, 1, INSTR(w.rest, '/') - 1) ELSE w.rest END AS feature_root
  FROM feature_walk w
  WHERE NOT (
    INSTR(w.rest, '/') > 0
    AND (
      SUBSTR(w.rest, 1, INSTR(w.rest, '/') - 1) IN ('app', 'pages', 'routes')
      OR SUBSTR(w.rest, 1, INSTR(w.rest, '/') - 1) GLOB '(*)'
    )
  )
),
named AS (
  SELECT
    s.*,
    LOWER(s.base_cs) AS base,
    LOWER(s.stem_cs) AS stem,
    fr.feature_root
  FROM source_rooted s
  JOIN feature_roots fr ON fr.file = s.file
),
targets AS (
  SELECT
    n.*,
    (n.stem LIKE '%util%' OR n.stem LIKE '%helper%' OR n.stem IN ('common', 'misc', 'shared', 'lib')) AS grab_bag_name
  FROM named n
  WHERE n.base NOT LIKE 'index.%'
    AND n.runtime_exports_count > 1
    AND n.base NOT LIKE '%.types.%'
    AND n.base NOT LIKE '%.schema.%'
    AND n.base NOT LIKE '%.dto.%'
    AND n.stem NOT IN ('types', 'schema', 'schemas', 'dto', 'dtos')
    AND n.stem NOT LIKE '%-types'
    AND n.stem NOT LIKE '%\_types' ESCAPE '\'
    AND n.stem_cs NOT GLOB '*?Types'
    AND n.stem_cs NOT GLOB '*?Schema'
    AND n.stem_cs NOT GLOB '*?Schemas'
    AND n.stem_cs NOT GLOB '*?Dto'
    AND n.stem_cs NOT GLOB '*?Dtos'
    AND NOT EXISTS (
      SELECT 1 FROM file_symbols fs
      WHERE fs.file = n.file
      GROUP BY fs.file
      HAVING SUM(CASE WHEN fs.name GLOB '*Schema' OR fs.name GLOB '*Schemas' OR fs.name GLOB '*Dto' THEN 1 ELSE 0 END) * 2 >= COUNT(*)
    )
),
foreign_imports AS (
  SELECT DISTINCT si.from_file, si.to_file, si.symbol_name, c.feature_root AS caller_root
  FROM symbol_imports si
  JOIN targets t ON t.file = si.to_file
  JOIN named c ON c.file = si.from_file
  WHERE si.symbol_name != '*'
    AND c.base NOT LIKE '%.test.%'
    AND c.base NOT LIKE '%.spec.%'
    AND c.feature_root != t.feature_root
),
caller_pairs AS (
  SELECT
    a.to_file,
    COUNT(DISTINCT a.from_file) AS total_callers,
    COUNT(DISTINCT a.symbol_name) AS total_symbols,
    COUNT(DISTINCT a.caller_root) AS caller_features
  FROM foreign_imports a
  GROUP BY a.to_file
  HAVING COUNT(DISTINCT a.from_file) >= 4 AND COUNT(DISTINCT a.symbol_name) >= 4
),
overlap_pairs AS (
  SELECT
    a.to_file,
    COUNT(DISTINCT a.from_file || '|' || b.from_file) AS overlapping_caller_pairs
  FROM foreign_imports a
  JOIN foreign_imports b
    ON a.to_file = b.to_file
   AND a.symbol_name = b.symbol_name
   AND a.from_file < b.from_file
  GROUP BY a.to_file
)
SELECT
  cp.to_file AS subject,
  cp.total_callers || ' callers from ' || cp.caller_features || ' other features each import completely separate exports (' || cp.total_symbols || ' total) from this file with zero overlap — a strong sign it bundles unrelated concerns.' AS detail,
  cp.to_file AS file,
  1 AS line
FROM caller_pairs cp
JOIN targets t ON t.file = cp.to_file
LEFT JOIN overlap_pairs op ON op.to_file = cp.to_file
WHERE COALESCE(op.overlapping_caller_pairs, 0) = 0
  AND (
    t.grab_bag_name
    OR (t.lines >= 100 AND t.exports_count >= 6 AND cp.caller_features >= 2)
  )
ORDER BY cp.total_callers DESC, cp.to_file ASC;
