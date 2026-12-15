import { FindOperator } from 'typeorm';
import { PrsService } from './prs.service';

/** In-memory rows with just the queries upsertDailyPR makes. */
function setup() {
	const rows: any[] = [];
	const matches = (row: any, where: any) =>
		Object.entries(where).every(([key, expected]) => {
			if (!(expected instanceof FindOperator)) return row[key] === expected;
			if (expected.type === 'not') return row[key] !== expected.value;
			if (expected.type === 'lessThan') return row[key] < expected.value;
			throw new Error(`unexpected operator ${expected.type}`);
		});
	const find = async ({ where, order = {}, take }: any) => {
		const [[key, direction] = [undefined, undefined]] = Object.entries(order) as any[];
		const found = rows.filter(row => matches(row, where));
		if (key) found.sort((a, b) => (a[key] > b[key] ? 1 : -1) * (direction === 'DESC' ? -1 : 1));
		return found.slice(0, take);
	};
	const records = {
		find,
		findOne: async (options: any) => (await find(options))[0] ?? null,
		update: async (where: any, patch: any) => rows.filter(row => matches(row, where)).forEach(row => Object.assign(row, patch)),
		save: async (data: any) => {
			const existing = rows.find(row => row.id === data.id && data.id);
			if (existing) return Object.assign(existing, data);
			const created = { id: `r${rows.length + 1}`, ...data };
			rows.push(created);
			return created;
		},
	};
	const service: any = Object.create(PrsService.prototype);
	service.exerciseRecordRepo = records;
	service.userRepo = { findOne: async () => ({ id: 'u1' }) };
	const log = (date: string, weight: number, done = true) => service.upsertDailyPR('u1', 'Squat', date, [{ weight, reps: 5, done, setNumber: 1 }]);
	const holder = () => rows.filter(row => row.isPersonalRecord).map(row => row.date);
	return { rows, log, holder };
}

describe('PrsService personal records', () => {
	it('keeps the record when the same day is saved again', async () => {
		const { rows, log, holder } = setup();
		await log('2026-12-01', 50);
		await log('2026-12-08', 60);
		await log('2026-12-08', 60);
		expect(holder()).toEqual(['2026-12-08']);
		expect(rows).toHaveLength(2);
		expect(rows[1].workoutSets[0].isPr).toBe(true);
	});

	it('gives the record back when the day is corrected to a lower weight', async () => {
		const { log, holder } = setup();
		await log('2026-12-01', 50);
		await log('2026-12-08', 600);
		await log('2026-12-08', 40);
		expect(holder()).toEqual(['2026-12-01']);
	});

	it('does not count an unfinished set as a record', async () => {
		const { log, holder } = setup();
		const result = await log('2026-12-01', 50, false);
		expect(holder()).toEqual([]);
		expect(result.newPR).toBeNull();
	});
});
