# Agentic valgomat: design

*Draft 1, 7 December 2026. Valgomat first; the AI-native party layer is designed here but built later.*

## What it does

1. A voter has a ~20 minute chat with an interview agent that adapts to them and builds a precise, evidence-backed profile of what they care about and why.
2. The voter gets a party match against the parties' actual 2025–2029 programmes, with a transparent score, an explanation, and quotes with page numbers.
3. The profile persists as the voter's **voting agent**. With the voter's consent, the admin (later: an AI-native party) can ask the pool of voting agents new policy questions and get an aggregated, reasoned answer.

## Pieces

```
CONSTITUTION.md        public rules for the interview agent (loaded verbatim into its prompt)
data/issues.json       46 policy statements across 12 areas, scale -2..+2
data/sources/          programme PDFs, extracted text, sources.json (URL, title)
data/parties/*.json    each party's stance, salience, summary, verbatim quote + page, per issue
src/interview.ts       the interview agent
src/profile.ts         the voter profile = the voting agent's state
src/match.ts           party scoring (code) + explanation (model)
src/agent.ts           voting agents answering new questions; pool polling + summary
src/server.ts          HTTP API; public/ is the web UI (index, result, constitution, admin)
scripts/               PDF text extraction, party position extraction, simulated-voter calibration
```

## 1. The interview agent

Each voter message triggers one model call that returns structured output: a **patch to the profile** (what was learned from this message) and the **next message** (plus optional quick-reply buttons). The agent sees:

- the constitution;
- the profile so far;
- **information targets**: issues the voter hasn't covered where the parties disagree most (standard deviation of party stances, weighted by how central the issue is in the programmes). This is what makes each question sharpen the party match instead of walking through a list;
- the clock and phase: opening (life situation, what's on their mind) → exploration (depth on the voter's own concerns, values, trade-offs, challenges) → coverage (quick passes over high-value gaps, explicit prioritisation) → wrap-up (summarise back, voter confirms or corrects).

It is not a questionnaire: the voter's own topics lead, and the issue list is only the coordinate system the answers are mapped onto. Views outside the list are kept as `other_positions` and used in the explanation and by the voting agent.

**Opinionated but impartial** (see CONSTITUTION.md §5): the agent separates facts, likely consequences, and values. It corrects clear factual errors and points out when a preferred policy likely works against the voter's own stated goal, with stated uncertainty, once, and only where it matters for the vote. Values are the voter's. Every challenge is logged in the profile (`challenges`: claim, info given, reaction, changed view or not), and **the profile records what the voter ended up believing, not what the agent argued**.

## 2. The voter profile (= voting agent)

```
summary, life_context (no identifiers), core_values[weight], top_concerns[intensity],
positions[issue_id → stance -2..2, importance 0-3, confidence 0-1, evidence, nuance],
other_positions, red_lines, tradeoffs, challenges, open_questions
```

`confidence` separates what the voter said outright from what the agent inferred. `importance` is what makes this better than a valgomat that weighs every question the same.

## 3. Party match

Score per party = weighted mean agreement over the voter's positions, where agreement = 1 − |voter − party| / 4 and weight = importance weight (0.25/1/2/4) × confidence × (0.6 + 0.4 × the party's salience on the issue). The weight is also multiplied by a topic factor from the voter's ranking of topic areas at the start: each step down the ranking keeps 70% of the weight of the one above, areas the voter leaves out get almost nothing, and someone who picks a single area gets nearly all the weight there (a ranking alone can't say "only this matters", so the cutoff carries that). It is computed in code so it is reproducible and explainable; the model only writes the narrative and flags red-line conflicts and caveats. The result page shows every issue with the party's quote and page number.

**Political maps.** The result page also plots the voter, the parties and a median voter on three two-axis maps: economy × values, climate × district, Europe × immigration (`data/axes.json`, `src/maps.ts`). Each axis is a signed average of stances on 2–12 issues. "Median-velger 2025" is the vote-share-weighted median of the party positions per axis, using the 2025 result (Rødt left out until its programme is in). A median of real users is added once at least 10 finished voters who agreed to the pool exist, and is labelled with its count, because users are self-selected and not representative.

**Party data.** Positions are extracted by Claude from the full programme text (`scripts/extract-positions.ts`), with a verbatim quote and page per issue. Each quote is then string-matched against the programme text (`quote_verified`); currently 351 of 368 quotes match. The PDF's sha256 and download date are stored, so every position traces back to a specific document. A human should still review the matrix before launch (a party-by-issue table is easy to eyeball).

Not yet done: Rødt (roedt.no rate-limited downloads today; the adopted programme is at roedt.no/fil/25ba75b9…pdf), and Stortinget voting records (data.stortinget.no) as a second source, which would let the match reflect what parties vote for, not only what they promise.

## 4. Voting agents and the admin poll (built, basic)

`askAgent(profile, question)` answers as the voter's representative: stance, importance, **confidence that the profile actually supports the answer** (low when extrapolating), reasoning, and conditions that would change the view. `pollPool(question)` asks every finished, consenting agent, aggregates the distribution and an importance×confidence-weighted support score, and asks an analyst model for a summary, arguments for/against, conditions for broader support, and a recommendation. `/admin.html` is the UI.

Things that will matter at a few thousand voters: the sample from Facebook ads will not be representative, so results need post-stratification weights (age, region, past vote; we'd ask for coarse demographics with consent); and polling thousands of agents per question should use the Batch API (half price) and a cheaper pool model.

## 5. AI-native party layer (design only)

Two roles, per Fredrik's description:

- **Core policy analyst**: a high-effort agent that researches a topic deeply (evidence, costs, trade-offs, what other countries do) and drafts positions.
- **Constituent check**: each draft is put to the voting agents; the analyst revises to maximise constituents' aggregate preferences (weighted by importance and confidence, protecting strong minority preferences), and records the trade-offs it made.

Outputs:

1. **Votes on Stortinget cases.** Pull upcoming cases and votes from data.stortinget.no → analyst writes a recommendation with reasoning → poll agents → publish "how we would vote, and why", with the constituent distribution.
2. **Live partiprogram.** One section per policy area, each with the current position, the reasoning, the constituent support behind it, and a changelog. Regenerated when the voter pool shifts or new evidence arrives.

## 6. GDPR: decisions for Fredrik

Political opinions are special-category data (GDPR art. 9). What's built now:

- Explicit consent before the chat; a **separate, optional** consent for the voting-agent pool.
- Pseudonymous: random id, no name/contact asked; the agent is told never to store identifiers.
- The voter can see their profile, withdraw pool consent, and delete everything.
- The admin sees aggregates and agent answers, not transcripts or individual profiles.
- Conversations are processed by Anthropic's API (needs a DPA; Anthropic offers one).

Open choices: who is the data controller (a company or association?), retention period, EU hosting, whether to ask coarse demographics for weighting, and whether to ever let the admin read individual (pseudonymous) profiles. Before scaling to thousands of real voters this needs a short DPIA.

## 7. Calibration

`scripts/simulate.ts` plays scripted personas (nurse, sheep farmer, founder, student, pensioner) through the full interview and checks the match lands on a plausible party. This is the cheap loop before testing with real people; next is 10–20 real conversations with a survey ("did this feel accurate?").

## 8. Running it

See README.md. Today it runs locally with the Claude Code login on this Mac (`LLM_BACKEND=claude-cli`); production needs an Anthropic API key, a host, and an admin token.
