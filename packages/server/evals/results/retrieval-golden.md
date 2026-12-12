# Retrieval on the golden set (40 concepts)

80 questions; the top 5 chunks of each retrieval are scored by the concepts they come from. Intervals are 95% bootstrap intervals over questions.

| Strategy | Recall@5 | MRR | nDCG@5 | Degraded |
| --- | --- | --- | --- | --- |
| bm25 | 83.8% (75.6%–91.9%) | 71.0% (62.2%–79.6%) | 73.6% (65.3%–81.6%) | 0 |
| contextual | 88.8% (81.9%–95.0%) | 78.4% (70.7%–85.8%) | 80.4% (73.0%–87.0%) | 0 |
| full | 99.4% (98.1%–100.0%) | 100.0% (100.0%–100.0%) | 99.5% (98.5%–100.0%) | 0 |

| Against the baseline | Recall gain (paired) | Intervals apart |
| --- | --- | --- |
| contextual vs bm25 | 5.0% (-1.3%–12.5%) | no |
| full vs bm25 | 15.6% (7.5%–23.8%) | yes |
