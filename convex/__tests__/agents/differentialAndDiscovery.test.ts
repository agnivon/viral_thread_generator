import { describe, test, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  invokeWithFallbacks: vi.fn(),
  tavilySearch: vi.fn(),
  jinaRead: vi.fn(),
}));

vi.mock("../../lib/agents/utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/agents/utils.js")>();
  return {
    ...actual,
    invokeWithFallbacks: mocks.invokeWithFallbacks,
  };
});

vi.mock("@tavily/core", () => ({
  tavily: vi.fn(() => ({
    search: mocks.tavilySearch,
  })),
}));

vi.mock("../../lib/clients/jina.js", () => ({
  JinaClient: class MockJinaClient {
    read = mocks.jinaRead;
  },
}));

import {
  buildDifferentialCriticUserPrompt,
  buildWriterRevisionContext,
  calculateMonotonicScore,
  detectDeterministicDraftRegressions,
  processDifferentialEvaluation,
  reconcileSurgicalDraft,
} from "../../lib/agents/utils.js";
import * as newsNodes from "../../lib/agents/news/nodes.js";
import * as socialNodes from "../../lib/agents/social_media/nodes.js";
import * as topicNodes from "../../lib/agents/topic/nodes.js";
import * as clickbaitNodes from "../../lib/agents/clickbait/nodes.js";
import {
  NEWS_CRITIC_PROMPT,
  NEWS_DIFFERENTIAL_CRITIC_PROMPT,
} from "../../lib/agents/news/prompts.js";
import {
  SOCIAL_MEDIA_CRITIC_PROMPT,
  SOCIAL_MEDIA_DIFFERENTIAL_CRITIC_PROMPT,
} from "../../lib/agents/social_media/prompts.js";
import {
  TOPIC_VIRALITY_CRITIC_PROMPT,
  TOPIC_DIFFERENTIAL_CRITIC_PROMPT,
} from "../../lib/agents/topic/prompts.js";
import {
  CLIFFHANGER_WRITER_PROMPT,
  CLICKBAIT_CRITIC_PROMPT,
  CLICKBAIT_DIFFERENTIAL_CRITIC_PROMPT,
} from "../../lib/agents/clickbait/prompts.js";
import { validateThreadDraftContent } from "../../lib/agents/tools.js";
import * as newsTools from "../../lib/agents/news/tools.js";
import { extractDiscoveryTopic, DialecticRetrievalNode } from "../../lib/agents/discovery/nodes.js";
import { executeDialecticRetrieval } from "../../lib/agents/discovery/retrieval.js";

describe("Section 3 - Differential Critic & Surgical Rewrite Safeguards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("reconcileSurgicalDraft prevents positional shift when writer returns a subset array", () => {
    const previousDraft = [
      "Original Post 1 Hook",
      "Original Post 2 Flawed Body",
      "Original Post 3 Strong Proof",
      "Original Post 4 Closer",
    ];
    // Writer flagged ONLY Post 2, accidentally returned 1 unlabeled replacement post:
    const subsetCandidate = ["Fixed Post 2 Rewrite Without Label"];
    const reconciled = reconcileSurgicalDraft(previousDraft, subsetCandidate, [2]);

    // Post 1 MUST stay untouched; Post 2 gets the targeted rewrite; Post 3 & 4 preserved
    expect(reconciled).toEqual([
      "Original Post 1 Hook",
      "Fixed Post 2 Rewrite Without Label",
      "Original Post 3 Strong Proof",
      "Original Post 4 Closer",
    ]);
  });

  test("reconcileSurgicalDraft strips unintended Post N: labels but keeps pre-existing Post N: prefixes", () => {
    const previousDraft = [
      "Plain hook opening",
      "Post 2: Already prefixed body",
      "Plain closer text",
    ];
    const candidate = [
      "[Post 1]: Improved hook without label wanted",
      "Post 2: Updated body preserving intentional prefix",
      "Post 3: Improved closer without label wanted",
    ];

    const reconciled = reconcileSurgicalDraft(previousDraft, candidate, [1, 2, 3]);
    expect(reconciled).toEqual([
      "Improved hook without label wanted",
      "Post 2: Updated body preserving intentional prefix",
      "Improved closer without label wanted",
    ]);
  });

  test("detectDeterministicDraftRegressions catches exact duplicates, paraphrase duplicates, em-dashes, and Post N: leaks", () => {
    const draft = [
      "AI coding agents now write 40% of boilerplate pull requests across enterprise teams.",
      "AI coding agents now write 40% of boilerplate pull requests inside enterprise teams today.",
      "AI coding agents now write 40% of boilerplate pull requests across enterprise teams.",
      "Post 4: Broken label with an em dash — right here.",
    ];
    const prevDraft = ["H1", "B2", "B3", "Clean closer without label"];

    const regressions = detectDeterministicDraftRegressions(draft, prevDraft);
    const types = regressions.map((r) => `${r.post_index}:${r.violation_type}`);

    expect(types).toContain("2:duplicate_post");
    expect(types).toContain("3:duplicate_post");
    expect(types).toContain("4:formatting");
    expect(types).toContain("4:em_dash");
  });

  test("processDifferentialEvaluation enforces Option A cap (<85 stays unapproved) & edit-scoped vs thread-wide violations", () => {
    const evalLowScore = processDifferentialEvaluation({
      threadDraft: ["Hook fixed cleanly with specific metric.", "Distinct body copy explaining tradeoffs."],
      previousThreadDraft: ["Weak hook", "Distinct body copy explaining tradeoffs."],
      iterations: 1,
      previousScore: 76,
      bestViralityScore: 76,
      bestThreadDraft: ["Weak hook", "Distinct body copy explaining tradeoffs."],
      priorActionableCritiques: [{ post_index: 1, critique: "Weak hook", fix_directive: "Add metric" }],
      structuredResponse: {
        overall_critique: "Fixed Post 1 but overall pacing feels mediocre.",
        issue_evaluations: [
          { post_index: 1, prior_issue: "Weak hook", status: "resolved", reasoning: "Added 40% metric." },
        ],
        new_violations: [
          // Edit-scoped violation on UNEDITED Post 2 -> ignored!
          { post_index: 2, violation_type: "coherence_break", critique: "Transition is abrupt" },
          // Edit-scoped violation on EDITED Post 1 -> kept!
          { post_index: 1, violation_type: "ai_tell", critique: "Reads slightly robotic" },
        ],
        suggested_score: 82,
      },
    });

    expect(evalLowScore.is_approved).toBe(false);
    expect(evalLowScore.virality_score).toBeGreaterThanOrEqual(76);
    expect(evalLowScore.virality_score).toBeLessThan(85);
    expect(evalLowScore.post_critiques).toHaveLength(1);
    expect(evalLowScore.post_critiques[0].post_index).toBe(1);

    // Even with zero new violations and all prior resolved, suggested_score 82 does NOT snap to 88
    const evalCapBelow85 = processDifferentialEvaluation({
      threadDraft: ["Great unique hook sentence here.", "Completely distinct closing sentence."],
      previousThreadDraft: ["Weak hook", "Completely distinct closing sentence."],
      iterations: 1,
      previousScore: 76,
      priorActionableCritiques: [{ post_index: 1, critique: "Weak hook", fix_directive: "Add metric" }],
      structuredResponse: {
        overall_critique: "Decent but lacks punch for virality.",
        issue_evaluations: [
          { post_index: 1, prior_issue: "Weak hook", status: "resolved", reasoning: "Resolved." },
        ],
        new_violations: [],
        suggested_score: 82,
      },
    });
    expect(evalCapBelow85.is_approved).toBe(false);
    expect(evalCapBelow85.virality_score).toBe(82);
    expect(calculateMonotonicScore({ previousScore: 80, suggestedScore: 84, totalIssues: 1, resolvedCount: 1, hasNewViolations: false })).toBe(84);

    // Thread-wide factual_error on UNEDITED Post 2 MUST be accepted
    const evalFactualOnUnedited = processDifferentialEvaluation({
      threadDraft: ["Fixed hook about Microsoft cloud spending.", "Microsoft revenue dropped 90% in Q3."],
      previousThreadDraft: ["Weak hook", "Microsoft revenue dropped 90% in Q3."],
      iterations: 1,
      previousScore: 80,
      priorActionableCritiques: [{ post_index: 1, critique: "Weak hook", fix_directive: "Fix" }],
      structuredResponse: {
        overall_critique: "Post 2 contains an unverified factual hallucination.",
        issue_evaluations: [{ post_index: 1, prior_issue: "Weak hook", status: "resolved", reasoning: "Resolved" }],
        new_violations: [
          { post_index: 2, violation_type: "factual_error", critique: "Revenue did not drop 90% in source" },
        ],
        suggested_score: 68,
      },
    });
    expect(evalFactualOnUnedited.is_approved).toBe(false);
    expect(evalFactualOnUnedited.post_critiques.some((pc) => pc.post_index === 2)).toBe(true);
  });

  test("All 4 factory Differential Critic nodes pass source/dossier & previous draft context cleanly", async () => {
    mocks.invokeWithFallbacks.mockResolvedValue({
      structuredResponse: {
        overall_critique: "Verified cleanly against source.",
        issue_evaluations: [{ post_index: 1, prior_issue: "Need citation", status: "resolved", reasoning: "Grounded" }],
        new_violations: [],
        suggested_score: 90,
      },
    });

    const baseCritiques = [{ post_index: 1, critique: "Need citation", fix_directive: "Cite Q4 metric" }];

    // 1. News
    const newsRes = await newsNodes.ViralityCriticNode({
      raw_markdown: "NEWS_SOURCE_FACT_XYZ",
      research_context: "NEWS_RESEARCH_DETAIL",
      thread_draft: ["Updated Hook 1", "Body 2"],
      previous_thread_draft: ["Old Hook 1", "Body 2"],
      iterations: 1,
      virality_score: 76,
      post_critiques: baseCritiques,
      retries: { critic: 0, validator: 0 },
    } as unknown as Parameters<typeof newsNodes.ViralityCriticNode>[0]);
    const newsPrompt = String(mocks.invokeWithFallbacks.mock.calls[0][1].messages[0].content);
    expect(newsPrompt).toContain("<SOURCE_MATERIAL>\nNEWS_SOURCE_FACT_XYZ\n</SOURCE_MATERIAL>");
    expect(newsPrompt).toContain("<RESEARCH_CONTEXT>\nNEWS_RESEARCH_DETAIL\n</RESEARCH_CONTEXT>");
    expect(newsPrompt).toContain("<PREVIOUS_THREAD_DRAFT>");
    expect(newsPrompt).toContain("<MODIFIED_POST_INDICES>\nPost 1\n</MODIFIED_POST_INDICES>");
    expect((newsRes as { previous_thread_draft?: string[] }).previous_thread_draft).toEqual(["Updated Hook 1", "Body 2"]);

    // 2. Social Media
    await socialNodes.ViralityCriticNode({
      raw_markdown: "SOCIAL_SOURCE_FACT",
      research_context: "SOCIAL_RESEARCH_DETAIL",
      thread_draft: ["Updated Social 1", "Social 2"],
      previous_thread_draft: ["Old Social 1", "Social 2"],
      iterations: 1,
      virality_score: 76,
      post_critiques: baseCritiques,
      retries: { critic: 0, validator: 0 },
    } as unknown as Parameters<typeof socialNodes.ViralityCriticNode>[0]);
    const socialPrompt = String(mocks.invokeWithFallbacks.mock.calls[1][1].messages[0].content);
    expect(socialPrompt).toContain("<SOURCE_MATERIAL>\nSOCIAL_SOURCE_FACT\n</SOURCE_MATERIAL>");
    expect(socialPrompt).toContain("<RESEARCH_CONTEXT>\nSOCIAL_RESEARCH_DETAIL\n</RESEARCH_CONTEXT>");

    // 3. Topic
    await topicNodes.ViralityCriticNode({
      research_dossier: "TOPIC_DOSSIER_RECEIPT",
      thread_draft: ["Updated Topic 1", "Topic 2"],
      previous_thread_draft: ["Old Topic 1", "Topic 2"],
      iterations: 1,
      virality_score: 76,
      post_critiques: baseCritiques,
      retries: { critic: 0, validator: 0 },
    } as unknown as Parameters<typeof topicNodes.ViralityCriticNode>[0]);
    const topicPrompt = String(mocks.invokeWithFallbacks.mock.calls[2][1].messages[0].content);
    expect(topicPrompt).toContain("<DOSSIER>\nTOPIC_DOSSIER_RECEIPT\n</DOSSIER>");

    // 4. Clickbait
    await clickbaitNodes.ClickbaitViralityCriticNode({
      raw_markdown: "CLICKBAIT_SOURCE_FACT",
      research_context: "CLICKBAIT_RESEARCH_DETAIL",
      archetype: "Contrarian",
      shock_payload: "50% drop",
      withheld_mechanism: "hidden margin",
      high_arousal_valence: "shock",
      thread_draft: ["Updated Clickbait 1", "Clickbait 2"],
      previous_thread_draft: ["Old Clickbait 1", "Clickbait 2"],
      iterations: 1,
      virality_score: 76,
      post_critiques: baseCritiques,
      retries: { critic: 0, validator: 0 },
    } as unknown as Parameters<typeof clickbaitNodes.ClickbaitViralityCriticNode>[0]);
    const clickbaitPrompt = String(mocks.invokeWithFallbacks.mock.calls[3][1].messages[0].content);
    expect(clickbaitPrompt).toContain("<SOURCE_MATERIAL>\nCLICKBAIT_SOURCE_FACT\n</SOURCE_MATERIAL>");
    expect(clickbaitPrompt).toContain("<CLICKBAIT_STRATEGY>");
  });

  test("ScraperNode anchors prompt on <TARGET_URL>/<ARTICLE_TITLE> and persists article_title", async () => {
    const spy = vi.spyOn(newsTools.WebScraperTool, "invoke").mockResolvedValueOnce(
      JSON.stringify({
        markdown: "Clean primary body",
        images: ["https://cdn.example/img.png"],
        title: "Authoritative Target Headline",
        description: "Primary article description",
      })
    );
    mocks.invokeWithFallbacks.mockResolvedValueOnce({ content: "Summarized factual brief" });

    const res = await newsNodes.ScraperNode({
      url: "https://example.com/news/target-story",
      retries: { scraper: 0 },
    } as unknown as Parameters<typeof newsNodes.ScraperNode>[0]);

    expect(spy).toHaveBeenCalledTimes(1);
    const userMsg = String(mocks.invokeWithFallbacks.mock.calls[0][1][1].content);
    expect(userMsg).toContain("<TARGET_URL>\nhttps://example.com/news/target-story\n</TARGET_URL>");
    expect(userMsg).toContain("<ARTICLE_TITLE>\nAuthoritative Target Headline\n</ARTICLE_TITLE>");
    expect(res.article_title).toBe("Authoritative Target Headline");
  });

  test("prompt builders emit explicit 1-based post_index and char_count objects in <THREAD> and <PREVIOUS_THREAD_DRAFT>", () => {
    const previousDraft = ["First post hook", "Second post proof"];
    const currentDraft = ["First post hook", "Second post proof rewritten with data"];

    const writerCtx = buildWriterRevisionContext({
      threadDraft: currentDraft,
      critique: "Tighten post 2.",
      postCritiques: [
        { post_index: 2, critique: "Missing metric", fix_directive: "Add concrete %", status: "open" },
      ],
      characterCritique: "",
      guidance: "",
    });
    expect(writerCtx.previousDraftContext).toContain('"post_index": 1');
    expect(writerCtx.previousDraftContext).toContain(`"char_count": ${currentDraft[0].length}`);
    expect(writerCtx.previousDraftContext).toContain('"post_index": 2');
    expect(writerCtx.previousDraftContext).toContain(`"char_count": ${currentDraft[1].length}`);

    const criticPrompt = buildDifferentialCriticUserPrompt({
      iterations: 1,
      priorActionableCritiques: [
        { post_index: 2, critique: "Missing metric", fix_directive: "Add concrete %", status: "open" },
      ],
      threadDraft: currentDraft,
      previousThreadDraft: previousDraft,
      sourceContext: "<SOURCE_MATERIAL>\nFacts\n</SOURCE_MATERIAL>",
    });
    expect(criticPrompt).toContain("<PREVIOUS_THREAD_DRAFT>");
    expect(criticPrompt).toContain("<THREAD>");
    expect(criticPrompt).toContain('"post_index": 1');
    expect(criticPrompt).toContain('"post_index": 2');
    expect(criticPrompt).toContain(`"char_count": ${previousDraft[1].length}`);
    expect(criticPrompt).toContain(`"char_count": ${currentDraft[1].length}`);
    expect(criticPrompt).toContain("Post 2: Missing metric");
  });

  test("processDifferentialEvaluation recovers from 0-based post_index cross-wiring (trace k1755we4wpjmyvqjcc1w7jcj2n8jwfk8) and drops false <=500 char penalties", () => {
    // Reproduce 6-post clickbait trace: Posts 1..4 clean (except Post 1 em-dash for new_violation test),
    // Post 5 is 298 chars (valid <= 500) with repetition, Post 6 is clean.
    const post5Text = `${"Repetitive closer phrasing. ".repeat(9)}Extra factual proof closing cleanly.`;
    expect(post5Text.length).toBeGreaterThan(280);
    expect(post5Text.length).toBeLessThanOrEqual(500);

    const previousDraft = [
      "Post 1 opening hook",
      "Post 2 escalating point",
      "Post 3 structural mechanism",
      "Post 4 concrete numbers",
      "Post 5 outdated closing claim",
      "Post 6 weak call to action",
    ];
    const currentDraft = [
      "Post 1 opening hook — updated cadence",
      "Post 2 escalating point",
      "Post 3 structural mechanism",
      "Post 4 concrete numbers",
      post5Text,
      "Post 6 sharp payoff closing line",
    ];

    const evalResult = processDifferentialEvaluation({
      threadDraft: currentDraft,
      previousThreadDraft: previousDraft,
      editablePostIndices: [1, 5, 6],
      iterations: 1,
      previousScore: 76,
      priorActionableCritiques: [
        { post_index: 5, critique: "Missing payoff framing", fix_directive: "Ground Post 5 outcome", status: "open" },
        { post_index: 6, critique: "Weak ending beat", fix_directive: "Sharpen final payoff", status: "open" },
      ],
      structuredResponse: {
        overall_critique: "Prior issues fixed, spotted remaining mechanical/repetition gaps.",
        // DeepSeek emits 0-based indices (4 for Post 5, 5 for Post 6) with explicit "Post N:" prefixes
        issue_evaluations: [
          {
            post_index: 4,
            prior_issue: "Post 5: Missing payoff framing",
            status: "resolved",
            reasoning: "Post 5 now grounds the outcome.",
          },
          {
            post_index: 5,
            prior_issue: "Post 6: Weak ending beat",
            status: "resolved",
            reasoning: "Post 6 delivers a sharp payoff.",
          },
        ],
        new_violations: [
          // 0-based index 0 -> should normalize to 1-based Post 1 instead of being dropped out of bounds
          { post_index: 0, violation_type: "em_dash", critique: "Em dash detected in opening", fix_directive: "Replace em dash" },
          // 0-based index 4 -> must shift to Post 5 (NOT contaminate clean Post 4)
          { post_index: 4, violation_type: "repetition", critique: "Repeated closing phrasing", fix_directive: "Trim duplicate phrase" },
          // False character_limit alarm on Post 5 (<= 500 chars) -> must be dropped mechanically
          { post_index: 4, violation_type: "character_limit", critique: "Post exceeds 280 chars", fix_directive: "Shorten below 280" },
        ],
        suggested_score: 78,
      },
    });

    const lastAudit = evalResult.audit_history[evalResult.audit_history.length - 1];
    const resolvedPrior = lastAudit.post_critiques.filter((pc) => pc.status === "resolved");
    expect(resolvedPrior.map((pc) => pc.post_index)).toEqual([5, 6]);

    // Active post_critiques must map to Posts [1, 5], NEVER Post 4, and must drop false character_limit
    expect(evalResult.is_approved).toBe(false);
    expect(evalResult.post_critiques.map((pc) => pc.post_index)).toEqual([1, 5]);
    expect(evalResult.post_critiques.some((pc) => pc.post_index === 4)).toBe(false);
    expect(evalResult.post_critiques.some((pc) => pc.critique.includes("280 chars"))).toBe(false);
  });

  test("processDifferentialEvaluation retains latest unresolved reasoning without stacking and respects genuine 1-based matches", () => {
    const draft = ["Hook 1", "Body 2", "Body 3", "Body 4 missing proof", "Closer 5"];

    // Iteration 1 unresolved: appends [Still Unresolved]: reasoning
    const iter1 = processDifferentialEvaluation({
      threadDraft: draft,
      previousThreadDraft: ["Hook 1", "Body 2", "Body 3", "Old Body 4", "Old Closer 5"],
      iterations: 1,
      previousScore: 74,
      priorActionableCritiques: [
        { post_index: 4, critique: "Missing source metric", fix_directive: "Cite exact ARR number", status: "open" },
        { post_index: 5, critique: "Weak closer", fix_directive: "Add crisp takeaway", status: "open" },
      ],
      structuredResponse: {
        overall_critique: "Post 5 fixed; Post 4 still lacks exact metric.",
        issue_evaluations: [
          {
            post_index: 4,
            prior_issue: "Missing source metric",
            status: "unresolved",
            reasoning: "Still mentions growth qualitatively without dollar ARR.",
          },
          {
            post_index: 5,
            prior_issue: "Weak closer",
            status: "resolved",
            reasoning: "Takeaway is sharp now.",
          },
        ],
        new_violations: [],
        suggested_score: 80,
      },
    });

    expect(iter1.post_critiques).toHaveLength(1);
    expect(iter1.post_critiques[0].post_index).toBe(4);
    expect(iter1.post_critiques[0].fix_directive).toBe(
      "Cite exact ARR number\n[Still Unresolved]: Still mentions growth qualitatively without dollar ARR."
    );

    // Iteration 2 still unresolved: replaces previous [Still Unresolved] note instead of stacking
    const iter2 = processDifferentialEvaluation({
      threadDraft: draft,
      previousThreadDraft: draft,
      iterations: 2,
      previousScore: iter1.virality_score,
      priorActionableCritiques: iter1.post_critiques,
      structuredResponse: {
        overall_critique: "Post 4 changed phrasing but still skipped the ARR figure.",
        issue_evaluations: [
          {
            post_index: 4,
            prior_issue: "Missing source metric",
            status: "unresolved",
            reasoning: "Used revenue multiple instead of the $42M ARR figure.",
          },
        ],
        new_violations: [],
        suggested_score: 81,
      },
    });

    expect(iter2.post_critiques).toHaveLength(1);
    expect(iter2.post_critiques[0].fix_directive).toBe(
      "Cite exact ARR number\n[Still Unresolved]: Used revenue multiple instead of the $42M ARR figure."
    );
  });

  test("all pipeline differential critic prompts enforce 1-based post_index and >500 character_limit ceiling", () => {
    for (const prompt of [
      NEWS_DIFFERENTIAL_CRITIC_PROMPT,
      SOCIAL_MEDIA_DIFFERENTIAL_CRITIC_PROMPT,
      TOPIC_DIFFERENTIAL_CRITIC_PROMPT,
      CLICKBAIT_DIFFERENTIAL_CRITIC_PROMPT,
    ]) {
      expect(prompt).toContain("STRICT INDEXING & LENGTH RULES");
      expect(prompt).toContain("1-based");
      expect(prompt).toContain("char_count > 500");
      expect(prompt).toContain("char_count <= 500");
    }
  });

  test("validator and differential regressions block clickbait template slop while allowing clean instructional prose", () => {
    const sloppyDraft = [
      "189 passengers returned after 35 minutes. Here's where things got completely out of hand:",
      "Inspectors opened the logbook. What they found made everyone freeze:",
      "The billing rule sat in fine print. The reason why will make every viewer wince:",
      "Here is how to spot the exclusion before renewal.",
    ];
    const validation = validateThreadDraftContent({ thread_draft: sloppyDraft });
    expect(validation.isValid).toBe(false);
    expect(validation.errors).toHaveLength(4);

    // Deterministic regression detector also flags template slop on rewritten posts cleanly
    const diffRes = processDifferentialEvaluation({
      threadDraft: sloppyDraft,
      previousThreadDraft: ["Hook 1", "Body 2", "Body 3", "Closer 4"],
      iterations: 1,
      previousScore: 76,
      priorActionableCritiques: [
        { post_index: 1, critique: "Weak hook ending", fix_directive: "Add open loop", status: "open" },
      ],
      structuredResponse: {
        overall_critique: "Fixed.",
        issue_evaluations: [
          { post_index: 1, prior_issue: "Weak hook ending", status: "resolved", reasoning: "Updated." },
        ],
        new_violations: [],
        suggested_score: 90,
      },
    });
    expect(diffRes.is_approved).toBe(false);
    expect(diffRes.post_critiques.some((pc) => pc.critique.includes("banned_phrase"))).toBe(true);

    // Legitimate non-slop tutorial / technical prose is allowed
    const cleanValidation = validateThreadDraftContent({
      thread_draft: [
        "12ms latency dropped to 3ms after pooling connections.",
        "Careful indexing will make every query faster without extra RAM.",
        "Follow these steps to configure automated backups safely.",
      ],
    });
    expect(cleanValidation.isValid).toBe(true);
  });

  test("clickbait writer prompt bans canned cliffhangers and all Iter-1 critic prompts guide authenticity verification with source precedence", () => {
    expect(CLIFFHANGER_WRITER_PROMPT).toContain("NEVER use canned template fillers");
    expect(CLIFFHANGER_WRITER_PROMPT).not.toContain("MICRO-CLIFFHANGER ENDINGS");

    for (const prompt of [
      NEWS_CRITIC_PROMPT,
      SOCIAL_MEDIA_CRITIC_PROMPT,
      TOPIC_VIRALITY_CRITIC_PROMPT,
      CLICKBAIT_CRITIC_PROMPT,
    ]) {
      expect(prompt).toContain("content_authenticity_checker");
      expect(prompt).toContain("<SOURCE_MATERIAL>");
      expect(prompt).toContain("FACTUAL VERIFICATION & SOURCE PRECEDENCE");
    }
  });
});

describe("Section 4 - Topic Extraction & Discovery Retrieval Hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("extractDiscoveryTopic prefers verified articleTitle, strips markdown, avoids mid-word chop, handles underscores & rejects Access Denied", () => {
    expect(
      extractDiscoveryTopic(
        "https://portal.example/news/something_else_deadbeef",
        "- [The Catalyst: Top Stories Roundup of the Day]",
        "Fallback",
        "**Microsoft** declares [code red](https://example.com) over AI quality"
      )
    ).toBe("Microsoft declares code red over AI quality");

    // Rejects Access Denied articleTitle & Access Denied markdown body, falling back cleanly to underscore/hex-stripped URL slug
    expect(
      extractDiscoveryTopic(
        "https://news.example.com/2026/05/google_gemini_enterprise_pricing_shift_a1b2c3d4.html",
        "# Access Denied\nAccess to this page has been denied. Enable JavaScript.",
        "Fallback",
        "Access Denied"
      )
    ).toBe("google gemini enterprise pricing shift");

    // Word boundary truncation at <= 150 chars
    const longTitle = "Enterprise cloud adoption accelerates dramatically after major regional outage forces multi-region failover architecture across healthcare banks worldwide";
    const truncated = extractDiscoveryTopic(undefined, undefined, "Fallback", longTitle);
    expect(truncated.length).toBeLessThanOrEqual(150);
    expect(longTitle.startsWith(truncated)).toBe(true);
    expect(truncated.endsWith("worldwid")).toBe(false);
  });

  test("DialecticRetrievalNode avoids hardware clichés and marks parse_success false when 0 results", async () => {
    const prevKey = process.env.TAVILY_API_KEY;
    delete process.env.TAVILY_API_KEY;
    try {
      const result = await DialecticRetrievalNode({
        topic: "Figma Config Launch",
        search_vectors: [
          { vector: "structural_dependencies", vector_name: "Underlying Economics", queries: ["Figma pricing"] },
        ],
        retries: { retrieval: 0 },
      } as unknown as Parameters<typeof DialecticRetrievalNode>[0]);

      expect(result.parse_success).toBe(false);
      expect(result.retrieval_evidence[0].source).toBe("empty_retrieval_notice");
      expect(result.retrieval_evidence[0].snippet).not.toContain("supply chain realities");
      expect(result.retries.retrieval).toBe(1);
    } finally {
      if (prevKey === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = prevKey;
    }
  });

  test("executeDialecticRetrieval filters low-value URLs and discards blocked Jina responses", async () => {
    const prevKey = process.env.TAVILY_API_KEY;
    process.env.TAVILY_API_KEY = "test-tavily-key";
    try {
      mocks.tavilySearch.mockResolvedValueOnce({
        results: [
          { title: "Search Page", url: "https://duckduckgo.com/?q=test", content: "redirect" },
          { title: "PDF Report", url: "https://example.com/report.pdf", content: "binary" },
          { title: "Valid Deep Post", url: "https://engineering.example.com/post", content: "Valid summary" },
        ],
      });
      mocks.jinaRead.mockResolvedValueOnce({
        data: {
          title: "Just a moment...",
          content: "Enable JavaScript and cookies to continue.",
        },
      });

      const items = await executeDialecticRetrieval({
        vectors: [{ vector: "tradeoffs", vector_name: "Trade-offs", queries: ["query 1"] }],
        maxQueriesPerVector: 1,
        timeoutMs: 5000,
      });

      // Only the valid article URL should be attempted by Jina (not duckduckgo or .pdf)
      expect(mocks.jinaRead).toHaveBeenCalledTimes(1);
      expect(mocks.jinaRead).toHaveBeenCalledWith("https://engineering.example.com/post", expect.any(Object));
      // Blocked Jina output must NOT be attached as full_text
      const deepMatch = items.find((i) => i.url === "https://engineering.example.com/post");
      expect(deepMatch?.full_text).toBeUndefined();
    } finally {
      if (prevKey === undefined) delete process.env.TAVILY_API_KEY;
      else process.env.TAVILY_API_KEY = prevKey;
    }
  });
});
