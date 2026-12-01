import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPublicationCanonicalUrl,
  planRelatedVideoSelection,
  resolveContentSurface,
  selectRelatedPublicationCandidate,
} from '../../src/related-video/selector.mjs';

const channelProfile = {
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  content_lane: 'poke-quizz',
};

const targetPublication = {
  id: 'pub-target',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  title: 'Guess the Pokemon: Fire / Water',
  external_id: 'yt-target',
  metadata: {
    workflow_state: 'preview_uploaded',
    template_id: 'pokemon-type-challenge-v1',
    type_pair: ['fire', 'water'],
  },
};

const publishedSamePair = {
  id: 'pub-same-pair',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  status: 'published',
  external_id: 'yt-same-pair',
  public_url: 'https://youtube.com/shorts/yt-same-pair',
  published_at: '2026-08-03T12:00:00.000Z',
  title: 'Guess the Pokemon: Water / Fire',
  metadata: {
    workflow_state: 'published',
    template_id: 'pokemon-type-challenge-v1',
    type_pair: ['water', 'fire'],
  },
};

const publishedReusable = {
  id: 'pub-bug-ground',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  status: 'published',
  external_id: 'yt-bug-ground',
  public_url: 'https://youtube.com/shorts/yt-bug-ground',
  published_at: '2026-08-03T10:00:00.000Z',
  title: 'Guess the Pokemon: Bug / Ground',
  metadata: {
    workflow_state: 'published',
    template_id: 'pokemon-type-challenge-v1',
    type_pair: ['bug', 'ground'],
  },
};

const publishedRecentReuse = {
  id: 'pub-poison-flying',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  status: 'published',
  external_id: 'yt-poison-flying',
  public_url: 'https://youtube.com/shorts/yt-poison-flying',
  published_at: '2026-08-04T06:00:00.000Z',
  title: 'Guess the Pokemon: Poison / Flying',
  metadata: {
    workflow_state: 'published',
    template_id: 'pokemon-type-challenge-v1',
    type_pair: ['poison', 'flying'],
  },
};

const recentlyPublishedUsingReusableTarget = {
  id: 'pub-published-1',
  platform: 'youtube_shorts',
  account_key: 'poke-quizz-youtube',
  status: 'published',
  external_id: 'yt-published-1',
  public_url: 'https://youtube.com/shorts/yt-published-1',
  published_at: '2026-08-04T07:00:00.000Z',
  title: 'Published Video 1',
  metadata: {
    workflow_state: 'published',
    related_video: {
      target_publication_id: 'pub-bug-ground',
    },
  },
};

test('Poke Quizz selector excludes exact same type-pair targets', () => {
  const selected = selectRelatedPublicationCandidate(
    [targetPublication, publishedSamePair, publishedReusable],
    targetPublication,
    { channelProfile },
  );

  assert.equal(selected?.id, 'pub-bug-ground');
});

test('related-video planner avoids recently reused targets when alternatives exist', () => {
  const planned = planRelatedVideoSelection({
    publications: [
      targetPublication,
      publishedReusable,
      publishedRecentReuse,
      recentlyPublishedUsingReusableTarget,
    ],
    targetPublication,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
    recentReuseWindow: 5,
  });

  assert.equal(planned.candidate?.id, 'pub-poison-flying');
  assert.equal(planned.relatedVideo.selection_status, 'planned');
  assert.equal(planned.relatedVideo.target_publication_id, 'pub-poison-flying');
  assert.match(planned.relatedVideo.match_reason, /recent related-target reuse guard was respected/u);
});

test('related-video planner returns none when only same-pair published videos exist', () => {
  const planned = planRelatedVideoSelection({
    publications: [targetPublication, publishedSamePair],
    targetPublication,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
  });

  assert.equal(planned.candidate, null);
  assert.equal(planned.relatedVideo.selection_status, 'none');
  assert.match(planned.relatedVideo.match_reason, /excluding exact same Poke Quizz type pairs/u);
});

// ─── Long-form support (PR 3, 2026-12-01) ──────────────────────────
//
// Two facets of the same change:
//   1. A short target can select a long-form candidate from the same
//      channel; its canonical URL uses /watch?v=.
//   2. A long-form target is skipped entirely — Studio doesn't expose
//      the picker on watch-page uploads, so planning returns
//      not_applicable rather than wasting a selection on something
//      that will never apply.
// Channel-agnostic on purpose: no per-channel flag; long-form rows
// surface naturally once any channel starts publishing them.

const longFormCandidate = {
  id: 'pub-longform-fire-water',
  platform: 'youtube_shorts', // same channel platform; surface distinguishes format
  account_key: 'poke-quizz-youtube',
  status: 'published',
  external_id: 'yt-longform-1',
  published_at: '2026-08-03T11:00:00.000Z',
  title: 'Ultimate Fire vs Water Challenge',
  metadata: {
    workflow_state: 'published',
    content_surface: 'youtube_watch',
    template_id: 'pokemon-ultimate-quiz-v1',
    type_pair: ['fire', 'water'], // same pair as target — but exact-pair exclusion only kicks in for shorts
  },
};

test('resolveContentSurface detects long-form from metadata.content_surface', () => {
  assert.equal(resolveContentSurface({ metadata: { content_surface: 'youtube_watch' } }), 'youtube_watch');
  assert.equal(resolveContentSurface({ metadata: { content_surface: 'watch' } }), 'youtube_watch');
  assert.equal(resolveContentSurface({ metadata: { content_surface: 'long_form' } }), 'youtube_watch');
  assert.equal(resolveContentSurface({ metadata: { content_surface: 'youtube_shorts' } }), 'youtube_shorts');
  assert.equal(resolveContentSurface({}), 'youtube_shorts', 'default is shorts');
});

test('resolveContentSurface falls back to metadata.content_strategy.primary when content_surface missing', () => {
  assert.equal(resolveContentSurface({
    metadata: { content_strategy: { primary: 'long_form' } },
  }), 'youtube_watch');
  assert.equal(resolveContentSurface({
    metadata: { content_strategy: { primary: 'short_form' } },
  }), 'youtube_shorts');
});

test('getPublicationCanonicalUrl builds /watch URL for long-form, /shorts URL for shorts', () => {
  assert.equal(
    getPublicationCanonicalUrl({ external_id: 'abc123' }),
    'https://youtube.com/shorts/abc123',
  );
  assert.equal(
    getPublicationCanonicalUrl({ external_id: 'abc123', metadata: { content_surface: 'youtube_watch' } }),
    'https://youtube.com/watch?v=abc123',
  );
  assert.equal(
    getPublicationCanonicalUrl({ external_id: 'abc', public_url: 'https://custom/url' }),
    'https://custom/url',
    'explicit public_url always wins',
  );
});

test('long-form target returns not_applicable without searching the pool', () => {
  const longFormTarget = {
    ...targetPublication,
    id: 'pub-longform-target',
    metadata: { ...targetPublication.metadata, content_surface: 'youtube_watch' },
  };
  const planned = planRelatedVideoSelection({
    publications: [longFormTarget, publishedReusable, publishedRecentReuse],
    targetPublication: longFormTarget,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
  });
  assert.equal(planned.candidate, null);
  assert.equal(planned.relatedVideo.selection_status, 'not_applicable');
  assert.equal(planned.relatedVideo.apply_status, 'not_applicable');
  assert.equal(planned.relatedVideo.capability_status, 'not_applicable');
  assert.match(planned.relatedVideo.match_reason, /Long-form uploads do not use the related-video feature/u);
});

test('short target picks a long-form candidate when it exists in the same channel and lane', () => {
  // Build a short target in a non-poke-quizz lane so the exact-pair
  // exclusion doesn't fire and we can focus on the cross-surface boost.
  const nonPokeQuizzChannel = { ...channelProfile, content_lane: 'guess-the-pokemon' };
  const shortTarget = {
    ...targetPublication,
    id: 'pub-short-target',
    content_lane: 'guess-the-pokemon',
    metadata: { ...targetPublication.metadata, template_id: 'pokemon-guess-v1' },
  };
  const shortCandidate = {
    ...publishedRecentReuse,
    id: 'pub-short-sibling',
    content_lane: 'guess-the-pokemon',
    metadata: {
      ...publishedRecentReuse.metadata,
      template_id: 'pokemon-guess-v1',
      type_pair: ['poison', 'flying'],
    },
  };
  const longCandidate = {
    ...longFormCandidate,
    id: 'pub-long-sibling',
    content_lane: 'guess-the-pokemon',
    metadata: {
      ...longFormCandidate.metadata,
      template_id: 'pokemon-guess-v1',
      type_pair: ['ice', 'grass'],
    },
  };
  const planned = planRelatedVideoSelection({
    publications: [shortTarget, shortCandidate, longCandidate],
    targetPublication: shortTarget,
    channelProfile: nonPokeQuizzChannel,
    asOf: '2026-08-04T08:00:00.000Z',
  });
  assert.equal(planned.candidate?.id, 'pub-long-sibling', 'long-form in same lane beats short in same lane for a short target');
  assert.equal(planned.relatedVideo.target_url, 'https://youtube.com/watch?v=yt-longform-1');
  assert.equal(planned.relatedVideo.target_content_surface, 'youtube_watch');
  assert.match(planned.relatedVideo.match_reason, /long-form in the same lane/u);
});

test('short target still picks another short when no long-form candidate exists', () => {
  const planned = planRelatedVideoSelection({
    publications: [targetPublication, publishedReusable, publishedRecentReuse],
    targetPublication,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
  });
  assert.ok(planned.candidate);
  assert.match(planned.relatedVideo.target_url, /\/shorts\//u);
  assert.equal(planned.relatedVideo.target_content_surface, 'youtube_shorts');
});

// ─── Performance tier + age decay ──────────────────────────────────

test('performance-tier boost pulls a high-performing candidate above a topically-equivalent slow candidate', () => {
  // Four same-lane siblings (all in guess-the-pokemon lane, same template)
  // so the base topical score is identical. Metrics put one in the top
  // quartile of views/day; it should be picked over the equally-scoring
  // but slower siblings. 2x2 fixture is the minimum that computes a
  // quartile threshold.
  const nonPokeQuizzChannel = { ...channelProfile, content_lane: 'guess-the-pokemon' };
  const shortTarget = {
    ...targetPublication,
    id: 'pub-perf-target',
    content_lane: 'guess-the-pokemon',
    metadata: { ...targetPublication.metadata, template_id: 'pokemon-guess-v1' },
  };
  const siblings = Array.from({ length: 4 }, (_, i) => ({
    id: `pub-perf-sibling-${i}`,
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: `yt-perf-${i}`,
    published_at: '2026-08-01T00:00:00.000Z',
    content_lane: 'guess-the-pokemon',
    metadata: {
      workflow_state: 'published',
      template_id: 'pokemon-guess-v1',
      type_pair: [`t${i}`, `u${i}`],
    },
  }));
  const planned = planRelatedVideoSelection({
    publications: [shortTarget, ...siblings],
    targetPublication: shortTarget,
    channelProfile: nonPokeQuizzChannel,
    asOf: '2026-08-04T00:00:00.000Z', // 3 days after publish
    videoMetrics: {
      'pub-perf-sibling-0': { views: 100 },
      'pub-perf-sibling-1': { views: 150 },
      'pub-perf-sibling-2': { views: 200 },
      'pub-perf-sibling-3': { views: 50_000 }, // clearly top quartile
    },
  });
  assert.equal(planned.candidate?.id, 'pub-perf-sibling-3');
  assert.match(planned.relatedVideo.match_reason, /top-quartile performer/u);
});

test('age decay pushes a very old candidate below a fresh topically-equivalent one', () => {
  // Two identical-score siblings; one is 6 months old, the other 2 weeks
  // old. Without decay the recency tiebreaker already prefers fresh; with
  // decay the old one drops by a hard penalty so it stays behind even if
  // base recency tiebreak were close.
  const nonPokeQuizzChannel = { ...channelProfile, content_lane: 'guess-the-pokemon' };
  const shortTarget = {
    ...targetPublication,
    id: 'pub-age-target',
    content_lane: 'guess-the-pokemon',
    metadata: { ...targetPublication.metadata, template_id: 'pokemon-guess-v1' },
  };
  const old = {
    id: 'pub-age-old',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-old',
    published_at: '2026-02-01T00:00:00.000Z', // ~6 months before target asOf
    content_lane: 'guess-the-pokemon',
    metadata: { workflow_state: 'published', template_id: 'pokemon-guess-v1', type_pair: ['x', 'y'] },
  };
  const fresh = {
    id: 'pub-age-fresh',
    platform: 'youtube_shorts',
    account_key: 'poke-quizz-youtube',
    status: 'published',
    external_id: 'yt-fresh',
    published_at: '2026-07-20T00:00:00.000Z', // ~2 weeks before target asOf
    content_lane: 'guess-the-pokemon',
    metadata: { workflow_state: 'published', template_id: 'pokemon-guess-v1', type_pair: ['a', 'b'] },
  };
  const planned = planRelatedVideoSelection({
    publications: [shortTarget, old, fresh],
    targetPublication: shortTarget,
    channelProfile: nonPokeQuizzChannel,
    asOf: '2026-08-04T00:00:00.000Z',
  });
  assert.equal(planned.candidate?.id, 'pub-age-fresh');
});

test('videoMetrics is optional — selector works without it (graceful degradation)', () => {
  // Omitting videoMetrics means performance scoring is skipped; the base
  // topical score + recency tiebreak still decide. This is the current
  // production path until the caller wires up metrics fetching.
  const planned = planRelatedVideoSelection({
    publications: [
      targetPublication,
      publishedReusable,
      publishedRecentReuse,
    ],
    targetPublication,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
    // no videoMetrics
  });
  assert.ok(planned.candidate, 'selector must not crash or return null when metrics are absent');
});

test('selector_version is bumped to v2 so persisted related_video state reflects the new scoring', () => {
  const planned = planRelatedVideoSelection({
    publications: [targetPublication, publishedReusable, publishedRecentReuse],
    targetPublication,
    channelProfile,
    asOf: '2026-08-04T08:00:00.000Z',
  });
  assert.equal(planned.relatedVideo.selector_version, 'related-video-v2');
});
