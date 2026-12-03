// Monthly scorecard: before a scheduled run, check whether this month already has a scorecard,
// published in docs/scorecard or waiting on a scorecard/<date> branch. GitHub sometimes starts a
// scheduled run most of a day late, after the month's scorecard was run by hand.
//
//   node scorecard/already.mjs <docs/scorecard dir> [date]     (branch names on stdin, one per line)
//
// Prints "skip=true" or "skip=false" for $GITHUB_OUTPUT, and the reason on stderr.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { alreadyThisMonth } from './lib.mjs';

const [dir, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
const files = dir && existsSync(dir) ? readdirSync(dir) : [];
const branches = readFileSync(0, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
const found = alreadyThisMonth(date, { files, branches });
console.error(found ? `This month already has a scorecard (${found}); skipping the scheduled run.` : 'No scorecard yet this month.');
console.log(`skip=${found ? 'true' : 'false'}`);
