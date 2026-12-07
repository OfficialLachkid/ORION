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

test('default schedule fires Tuesday 09:30 (weekday=2, hour=9, minute=30)', () => {
  // Same morning as the Tuesday 09:15 social-media weekly review so
  // the operator reads both digests in one sitting, with a 15-minute
  // offset so the two posting bursts never compete for the same
  // Discord/Supabase rate window.
  assert.equal(DEFAULT_WEEKDAY, 2);
  assert.equal(DEFAULT_HOUR, 9);
  assert.equal(DEFAULT_MINUTE, 30);
  const plist = buildWeeklyOutreachReviewPlistContent(baseArgs);
  assert.match(plist, /<key>Weekday<\/key>\s*<integer>2<\/integer>/u);
  assert.match(plist, /<key>Hour<\/key>\s*<integer>9<\/integer>/u);
  assert.match(plist, /<key>Minute<\/key>\s*<integer>30<\/integer>/u);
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
