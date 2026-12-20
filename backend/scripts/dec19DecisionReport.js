/**
 * Dec 19 decision report (2026-12-20). READ ONLY: no orders, no settings.
 *   node scripts/dec19DecisionReport.js            — every account with Alpaca keys, plus paper `user`
 *   node scripts/dec19DecisionReport.js --archive  — also save the report to /reports (admin only)
 *
 * Writes:
 *   docs/DEC19_DECISION_REPORT.md
 *   raw broker data under OneDrive KiranRock-Backups/dec19-report/<date>/ (for re-runs)
 * The maths is in src/services/decisionReportService.js.
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { query } = require('../src/config/database');
const svc = require('../src/services/decisionReportService');

(async () => {
    const generatedAt = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }) + ' CT';
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    const rawDir = path.join(process.env.USERPROFILE || 'C:/Users/kiran', 'OneDrive', 'KiranRock-Backups', 'dec19-report', day);
    const users = (await query(`SELECT id, username FROM users
                                 WHERE (is_active AND alpaca_key_id IS NOT NULL) OR username = 'user'
                                 ORDER BY alpaca_paper NULLS LAST, username`)).rows;
    const results = [];
    for (const u of users) {
        try {
            process.stdout.write(`${u.username} … `);
            const r = await svc.buildAccount({ userId: u.id, username: u.username }, { rawDir });
            results.push(r);
            console.log(r.skipped || `${r.full?.days ?? 0} days, ${r.checks.fills} fills, cash gap ${r.checks.cashGap.toFixed(2)}`);
        } catch (err) {
            console.log('ERROR', err.message);
            results.push({ username: u.username, error: err.message });
        }
    }
    const md = svc.formatMarkdown(results, { generatedAt });
    const out = path.join(__dirname, '..', '..', 'docs', 'DEC19_DECISION_REPORT.md');
    fs.writeFileSync(out, md);
    fs.writeFileSync(path.join(rawDir, 'results.json'), JSON.stringify({ version: svc.VERSION, generatedAt, results }, null, 1));
    console.log(`\nReport: ${out}\nRaw data: ${rawDir}`);
    if (process.argv.includes('--archive')) {
        await require('../src/services/reportArchiveService').save({ kind: 'decision_report', title: `Dec 19 decision report — ${day}`, body: md, format: 'markdown', adminOnly: true });
        console.log('Saved to /reports (admin only)');
    }
    process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
