const SECTION_EVIDENCE_PATTERNS = {
  identity_source: [
    /\bbrief\b/iu, /\bcampaign\b/iu, /\bclips?\b/iu, /\bcreator\b/iu,
    /\bfootage\b/iu, /\bresources?\b/iu, /\bsource\b/iu,
  ],
  rights_distribution_timing: [
    /\bdeadline\b/iu, /\blicen[cs]e\b/iu, /\bmusic\b/iu, /\bpermission\b/iu,
    /\bplatforms?\b/iu, /\brights?\b/iu, /\bsubmit\b/iu, /\btiktok\b/iu,
    /\binstagram\b/iu, /\byoutube\b/iu,
  ],
  economics_review_performance: [
    /\bapproved?\b/iu, /\bbudget\b/iu, /\bengagement\b/iu, /\bmaximum\b/iu,
    /\bminimum\b/iu, /\bpaid\b/iu, /\bpayout\b/iu, /\breject/iu,
    /\bsubmit\b/iu, /\bviews?\b/iu,
  ],
  constraints_evidence_gaps: [
    /\battribution\b/iu, /\bbio\b/iu, /\bcaption/iu, /\bdisclos/iu,
    /\bduration\b/iu, /\bformats?\b/iu, /\bprohibit/iu, /\brequir/iu,
    /\brules?\b/iu, /\bseconds?\b/iu, /\bsetup\b/iu, /\btext\b/iu,
  ],
};

function evidenceSectionScore(section, extractionSection) {
  const text = `${section?.title || ''}\n${section?.body || ''}`;
  return (SECTION_EVIDENCE_PATTERNS[extractionSection] || [])
    .reduce((score, pattern) => score + (pattern.test(text) ? 1 : 0), 0);
}

function compactExtractionLinks(snapshot, evidenceSections) {
  const values = [
    ...(snapshot?.links || []),
    ...evidenceSections.map((section) => ({
      label: `Campaign guideline: ${section.title || 'linked evidence'}`,
      url: section.source_url,
    })),
  ];
  return values
    .filter((link) => link?.url)
    .sort((left, right) => {
      const priority = (link) => (/source|footage|resource|guideline|rules?/iu.test(
        String(link?.label || ''),
      ) ? 0 : 1);
      return priority(left) - priority(right);
    })
    .filter((link, index, all) => all.findIndex((item) => item.url === link.url) === index)
    .slice(0, 30);
}

export function projectCampaignExtractionEvidence(snapshot, section) {
  const evidenceSections = Array.isArray(snapshot?.evidenceSections)
    ? snapshot.evidenceSections
    : [];
  if (evidenceSections.length === 0) {
    return {
      title: String(snapshot?.title || '').slice(0, 1000),
      body: String(snapshot?.body || '').slice(0, 12000),
      links: compactExtractionLinks(snapshot, []),
      url: String(snapshot?.url || ''),
    };
  }
  const ranked = evidenceSections
    .map((item, index) => ({ item, index, score: evidenceSectionScore(item, section) }))
    .sort((left, right) => right.score - left.score
      || Number(left.item?.depth || 0) - Number(right.item?.depth || 0)
      || left.index - right.index);
  const bodyParts = [
    `CAMPAIGN PAGE\n${String(snapshot?.body || '').slice(0, 2500)}`,
  ];
  let bodyChars = bodyParts[0].length;
  for (const { item } of ranked) {
    if (bodyChars >= 7000) break;
    const remaining = 7000 - bodyChars;
    const header = `LINKED GUIDELINE: ${String(item?.title || 'Untitled').slice(0, 300)}\nSOURCE: ${String(item?.source_url || '').slice(0, 2000)}\n`;
    if (remaining <= header.length + 100) continue;
    const part = `${header}${String(item?.body || '').slice(0, Math.min(1800, remaining - header.length))}`;
    bodyParts.push(part);
    bodyChars += part.length;
  }
  return {
    title: String(snapshot?.title || '').slice(0, 1000),
    body: bodyParts.join('\n\n').slice(0, 7000),
    links: compactExtractionLinks(snapshot, evidenceSections),
    url: String(snapshot?.url || ''),
  };
}
