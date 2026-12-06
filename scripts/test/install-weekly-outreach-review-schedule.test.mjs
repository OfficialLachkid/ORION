import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_HOUR,
  DEFAULT_MINUTE,
  DEFAULT_WEEKDAY,
  PLIST_LABEL,
  buildWeeklyOutreachReviewPlistContent,
} from '../install-weekly-outreach-review-schedule.mjs';

const baseArgs = {
  nodePath: '/opt/homebrew/bin/node',
  scriptPath: '/Users/Agent/Workspace/ORION/scripts/run-weekly-outreach-review.mjs',
  workingDirectory: '/Users/Agent/Workspace/ORION',
  stdoutPath: '/tmp/weekly-outreach-review.stdout.log',
  stderrPath: '/tmp/weekly-outreach-review.stderr.log',
  weekday: DEFAULT_WEEKDAY,
  hour: DEFAULT_HOUR,
  minute: DEFAULT_MINUTE,
};

test('plist wires the correct launchd label', () => {
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, new RegExp(`<key>Label</key>\\s*<string>${PLIST_LABEL}</string>`, 'u'));
  assert.equal(PLIST_LABEL, 'io.vbj.orion.weekly-outreach-review');
});

test('plist points at run-weekly-outreach-review.mjs (not the video review)', () => {
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, /<string>[^<]*run-weekly-outreach-review\.mjs<\/string>/u);
  assert.doesNotMatch(plist, /run-weekly-analytics-review\.mjs/u);
});

test('default schedule fires Monday 08:00 (weekday=1, hour=8, minute=0)', () => {
  // Monday morning is a day after the Sunday social-media digest and
  // well separated from the Monday 09:15 pokemon analytics window, so
  // the two never compete for Supabase egress or Claude credits.
  assert.equal(DEFAULT_WEEKDAY, 1);
  assert.equal(DEFAULT_HOUR, 8);
  assert.equal(DEFAULT_MINUTE, 0);
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>1<\/integer>/u);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>8<\/integer>/u);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>0<\/integer>/u);
});

test('plist honors custom weekday + hour + minute', () => {
  const plist = buildWeeklyOutreachReviewPlistContent({
    ...baseArgs, weekday: 3, hour: 10, minute: 30,
  });
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>3<\/integer>/u);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>10<\/integer>/u);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/u);
});

test('plist uses StartCalendarInterval (weekly at a fixed time), not StartInterval', () => {
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, /<key>StartCalendarInterval<\/key>/u);
  assert.doesNotMatch(plist, /<key>StartInterval<\/key>/u);
});

test('plist wires PATH so claude + the supabase fetch find their binaries', () => {
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, /<key>PATH<\/key>/u);
  assert.match(plist, /\/opt\/homebrew\/bin/u);
});
