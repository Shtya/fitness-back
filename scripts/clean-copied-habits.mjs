/**
 * Before the per-account cache fix, "View as" copied the owner's habits into the other
 * person's account (and reminders were sent to them). This removes those copies.
 *
 * A copy is a habit, card or routine in --from whose id also exists in --owner; everything the
 * person made themself has its own id and is left alone. Copies are marked deleted (not erased),
 * so a phone that still has them saved does not bring them back. The owner is never changed.
 *
 * Deploy the frontend fix first. Usage (from backend/), the first form only lists:
 *   node scripts/clean-copied-habits.mjs --owner=you@mail --from=person@mail
 *   node scripts/clean-copied-habits.mjs --owner=you@mail --from=person@mail --apply
 */
import fs from 'fs';
import { pathToFileURL } from 'url';

/** Pure: the list with the owner's items marked deleted, and what was marked. */
export function markCopies(list, ownerList, now) {
	const ownerIds = new Set((ownerList || []).map(x => String(x?.id)));
	const copies = [];
	const next = (list || []).map(x => {
		if (!x || x.deletedAt || !ownerIds.has(String(x.id))) return x;
		copies.push(x);
		return { ...x, deletedAt: now, updatedAt: Math.max(now, (Number(x.updatedAt) || 0) + 1) };
	});
	return { next, copies };
}

async function main() {
	const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1]?.trim().toLowerCase();
	const owner = arg('owner');
	const from = arg('from');
	const apply = process.argv.includes('--apply');
	if (!owner || !from || owner === from) throw new Error('Give two different accounts: --owner=<email> --from=<email>');

	const env = Object.fromEntries(
		fs
			.readFileSync(new URL('../.env', import.meta.url), 'utf8')
			.split(/\r?\n/)
			.filter(line => line && !line.trim().startsWith('#') && line.includes('='))
			.map(line => {
				const i = line.indexOf('=');
				return [line.slice(0, i).trim(), line.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
			}),
	);
	const { default: pg } = await import('pg');
	const client = new pg.Client({
		host: env.DATABASE_HOST,
		port: Number(env.DATABASE_PORT || 5432),
		user: env.DATABASE_USER,
		password: env.DATABASE_PASSWORD,
		database: env.DATABASE_NAME,
	});
	await client.connect();
	try {
		await client.query('BEGIN');
		const rowOf = async email => {
			const { rows } = await client.query(
				`SELECT h.* FROM habit_trackers h JOIN users u ON u.id = h."userId" WHERE LOWER(TRIM(u.email)) = $1 FOR UPDATE OF h`,
				[email],
			);
			if (rows.length !== 1) throw new Error(`${email}: expected one habits record, found ${rows.length}`);
			return rows[0];
		};
		const mine = await rowOf(owner);
		const theirs = await rowOf(from);
		const now = Date.now();
		const patch = {};
		for (const key of ['habits', 'cards', 'routines']) {
			const { next, copies } = markCopies(theirs[key], mine[key], now);
			console.log(`${key}: ${copies.length} copied`);
			copies.forEach(x => console.log(`  - ${x.title || x.name || x.id}`));
			patch[key] = next;
		}
		// Reminder messages about the copies, already in their Habits chat.
		const ownerRoutines = new Set((mine.routines || []).map(x => String(x?.id)));
		const feed = (theirs.feed || []).filter(x => !ownerRoutines.has(String(x?.habitId)));
		console.log(`reminder messages: ${(theirs.feed || []).length - feed.length}`);
		if (!apply) {
			await client.query('ROLLBACK');
			console.log('\nNothing changed. Add --apply to remove them.');
			return;
		}
		await client.query(
			`UPDATE habit_trackers SET habits = $2::jsonb, cards = $3::jsonb, routines = $4::jsonb, feed = $5::jsonb, updated_at = now() WHERE id = $1`,
			[theirs.id, JSON.stringify(patch.habits), JSON.stringify(patch.cards), JSON.stringify(patch.routines), JSON.stringify(feed)],
		);
		await client.query('COMMIT');
		console.log('\nRemoved.');
	} finally {
		await client.end();
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
	main().catch(error => {
		console.error(error.message);
		process.exit(1);
	});
}
