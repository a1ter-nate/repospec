-- @id: perf:quadratic-hotspots-low
-- @name: Nested Loop Work Over Likely-Small Collections
-- @rung: R6
-- @severity: info
-- @statement: Code inside a loop scans a list, shifts an array, or spreads an accumulator, but the inner collection looks bounded (a small domain list, a per-item sub-array, a render-time option list) or the code lives in CI, tooling, or infrastructure scripts.
-- @why: These sites are technically O(n·m) but usually run over a handful of items; they only matter if the collections grow, so they are listed for awareness rather than as warnings.
-- @fix: If the collection can grow with user data, build a Set or Map once before the loop; otherwise no change is needed.
-- @benefit: Keeps the quadratic-hotspot warning list focused on loops over query results and unbounded inputs while still recording the lower-risk sites.
-- @source: Cormen et al. — Introduction to Algorithms (Asymptotic Complexity & Hash Tables) | https://mitpress.mit.edu/9780262046305/introduction-to-algorithms/
-- @applicability: SELECT CASE WHEN (SELECT COUNT(*) FROM metrics WHERE extractor_id = 'perf.complexity.v1' AND name = 'perf_scanned_files' AND value_num > 0) = 0 THEN 'No source files scanned by performance plugin.' ELSE '' END;

SELECT
  COALESCE(json_extract(payload_json, '$.symbol'), key) AS subject,
  COALESCE(json_extract(payload_json, '$.summary'), key) || ' Signal: ' || json_extract(payload_json, '$.hotspotSignal') || '. Fix: ' || COALESCE(json_extract(payload_json, '$.swapTo'), '') AS detail,
  file,
  line
FROM facts
WHERE kind = 'perf_antipattern'
  AND json_extract(payload_json, '$.severity') = 'medium'
  AND json_extract(payload_json, '$.hotspotSignal') IS NOT NULL
ORDER BY file, line;
