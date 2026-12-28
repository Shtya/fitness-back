import { FitnessLeadsJobStatus } from './entities/fitness-leads.entity';
import { FITNESS_CITIES } from './fitness-leads.config';
import { GooglePlacesError } from './fitness-google-places.service';
import { FitnessLeadsService } from './fitness-leads.service';
import { extractCityFromAddress } from './fitness-leads.utils';
import { PlaceCollector, searchPlan } from './lead-search';

jest.mock('./fitness-leads.utils', () => ({
	...jest.requireActual('./fitness-leads.utils'),
	sleep: () => Promise.resolve(),
}));

const place = (n: number, extra = {}) => ({
	id: `g${n}`,
	displayName: { text: `Gym ${n}` },
	internationalPhoneNumber: `+20 100 ${String(n).padStart(7, '0')}`,
	formattedAddress: 'Egypt',
	...extra,
});

/** Just enough of a repository: rows in a Map, matched by equality. */
function fakeRepo(idKey = 'id') {
	const rows = new Map<string, any>();
	let made = 0;
	const matches = (where: any) => [...rows.values()].filter(row => Object.entries(where).every(([k, v]) => typeof v === 'object' || row[k] === v));
	return {
		rows,
		create: (data: any) => ({ ...data }),
		save: async (data: any) => {
			for (const row of [].concat(data)) {
				row[idKey] ||= `row${++made}`;
				row.updatedAt = new Date();
				row.createdAt ||= row.updatedAt;
				rows.set(row[idKey], row);
			}
			return data;
		},
		findOne: async ({ where }: any) => (matches(where)[0] ? { ...matches(where)[0] } : null),
		find: async ({ where }: any) => matches(where),
		count: async ({ where }: any) => matches(where).length,
		update: async (where: any, patch: any) => {
			const hit = matches(where);
			hit.forEach(row => Object.assign(row, patch, { updatedAt: new Date() }));
			return { affected: hit.length };
		},
		delete: async (where: any) => matches(where).forEach(row => rows.delete(row[idKey])),
	};
}

function setup(textSearchPage: jest.Mock) {
	const jobs = fakeRepo();
	const leads = fakeRepo();
	const osm = { search: jest.fn(async () => []), searchCountry: jest.fn(async () => []) };
	const enrich = { enrichFromWebsite: jest.fn(async () => ({ emails: ['info@gym.com'], social: {}, sourceUrl: 'https://gym.com', verification: null, emailSource: 'Website' })) };
	const service = new FitnessLeadsService(
		jobs as any,
		leads as any,
		{ resolveApiKey: async () => 'key' } as any,
		{ textSearchPage } as any,
		osm as any,
		enrich as any,
		{} as any,
	);
	const ended = async (id: string) => {
		for (let i = 0; i < 2000; i++) {
			const job = jobs.rows.get(id);
			if (!job || ['done', 'failed'].includes(job.status)) return job;
			await new Promise(resolve => setImmediate(resolve));
		}
		throw new Error('the search never ended');
	};
	return { service, jobs, leads, osm, enrich, ended };
}

/** Endless new businesses, 20 at a time. */
const endless = () => {
	let n = 0;
	return jest.fn(async (..._args: any[]) => ({ places: Array.from({ length: 20 }, () => place(++n)), next: 'more' }));
};

describe('searchPlan', () => {
	it('spreads each keyword over all the cities, and leaves districts for last', () => {
		const plan = searchPlan(['gym', 'coach'], ['Cairo', 'Tanta']);
		expect(plan.slice(0, 4).map(s => `${s.keyword}/${s.place}`)).toEqual(['gym/Cairo', 'gym/Tanta', 'coach/Cairo', 'coach/Tanta']);
		expect(plan[4]).toEqual({ keyword: 'gym', city: 'Cairo', place: 'Nasr City, Cairo' });
	});
});

describe('PlaceCollector', () => {
	it('keeps one of each id and phone, and stops at the limit', () => {
		const found = new PlaceCollector(3);
		expect(found.take([place(1), place(1), place(2, { id: 'osm-9', internationalPhoneNumber: '+201000000001' })])).toHaveLength(1);
		expect(found.take([place(3), place(4), place(5)])).toHaveLength(2);
		expect(found.full).toBe(true);
	});
});

it('files an address under the most specific city', () => {
	expect(extractCityFromAddress('90 St, New Cairo, Cairo Governorate', FITNESS_CITIES.eg, '')).toBe('New Cairo');
});

describe('a search', () => {
	it('covers every city of the country and gathers thousands', async () => {
		const google = endless();
		const { service, leads, osm, ended } = setup(google);
		const { jobId } = await service.start('u1', { countryKey: 'eg', allCities: true, categories: ['gym'], maxPlaces: 3000 });
		const job = await ended(jobId);
		expect(job).toMatchObject({ status: 'done', leadsCount: 3000, allCities: true, errorMessage: null, googleRequests: 150 });
		expect(leads.rows.size).toBe(3000);
		expect(new Set(google.mock.calls.map(c => c[1])).size).toBeGreaterThan(FITNESS_CITIES.eg.length);
		expect(osm.searchCountry).not.toHaveBeenCalled();
	});

	it('does not pay for a next page when a page brings nothing new', async () => {
		const google = jest.fn(async () => ({ places: [place(1)], next: 'more' }));
		const { service, osm, ended } = setup(google);
		const { jobId } = await service.start('u1', { countryKey: 'bh', cities: ['Sitra', 'Saar'], categories: ['gym'], maxPlaces: 100 });
		expect(await ended(jobId)).toMatchObject({ status: 'done', leadsCount: 1, googleRequests: 3 });
		expect(osm.search).not.toHaveBeenCalled();
	});

	it('stops when told to, keeping what it found', async () => {
		let service: FitnessLeadsService;
		let id = '';
		const pages = endless();
		const google = jest.fn(async (...args: any[]) => {
			if (google.mock.calls.length === 4) await service.stopJob(id, 'u1');
			return pages(...args);
		});
		const all = setup(google);
		service = all.service;
		id = (await service.start('u1', { countryKey: 'eg', allCities: true, categories: ['gym'], maxPlaces: 3000 })).jobId;
		await all.ended(id);
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(google).toHaveBeenCalledTimes(4);
		expect(all.jobs.rows.get(id)).toMatchObject({ status: FitnessLeadsJobStatus.DONE, stoppedByUser: true, leadsCount: 80 });
	});

	/** Each question has its own 20 businesses, so asking one twice shows. */
	const byQuestion = () => {
		const ids = new Map<string, number>();
		return jest.fn(async (..._args: any[]) => {
			const base = (ids.get(_args[1]) ?? ids.set(_args[1], ids.size + 1).get(_args[1])) * 100;
			return { places: Array.from({ length: 20 }, (_, i) => place(base + i, { formattedAddress: `${base + i} St`, websiteUri: `https://g${base + i}.com` })), next: null as string | null };
		});
	};
	const asked = (google: jest.Mock) => google.mock.calls.map(c => c[1]);

	it('continues after a refused request from the question it was on, without repeats', async () => {
		const pages = byQuestion();
		let broken = true;
		const google = jest.fn(async (...args: any[]) => {
			if (broken && google.mock.calls.length === 4) throw new GooglePlacesError(403, 'quota');
			return pages(...args);
		});
		const { service, leads, enrich, ended } = setup(google);
		const { jobId } = await service.start('u1', { countryKey: 'bh', cities: ['Sitra', 'Saar'], categories: ['gym', 'coach', 'yoga'], maxPlaces: 5000, useOsm: false });
		expect(await ended(jobId)).toMatchObject({ status: 'done', leadsCount: 60, errorMessage: 'Google Places: quota' });
		expect(enrich.enrichFromWebsite).toHaveBeenCalledTimes(60);
		expect((await service.getJob(jobId, 'u1')).canResume).toBe(true);
		broken = false;
		await service.resumeJob(jobId, 'u1');
		const job = await ended(jobId);
		expect(job).toMatchObject({ status: 'done', errorMessage: null, progressPercent: 100 });
		expect((await service.getJob(jobId, 'u1')).canResume).toBe(false);
		expect(asked(google)[4]).toBe(asked(google)[3]);
		expect(new Set(asked(google)).size).toBe(google.mock.calls.length - 1);
		expect(new Set([...leads.rows.values()].map(l => l.phone)).size).toBe(leads.rows.size);
		expect(job.leadsCount).toBe(leads.rows.size);
		// Only the new businesses' websites are visited.
		expect(enrich.enrichFromWebsite).toHaveBeenCalledTimes(leads.rows.size);
	});

	it('continues a search whose server restarted, even one that kept no position', async () => {
		const google = byQuestion();
		const { service, jobs, leads, ended } = setup(google);
		const { jobId } = await service.start('u1', { countryKey: 'bh', cities: ['Sitra', 'Saar'], categories: ['gym', 'coach'], maxPlaces: 5000, useOsm: false });
		await ended(jobId);
		const all = leads.rows.size;
		const questions = asked(google).length;
		// As a restart leaves it: running, silent, on its third question.
		const row = jobs.rows.get(jobId);
		Object.assign(row, { status: 'running', updatedAt: new Date(Date.now() - 600_000) });
		row.steps = row.steps.map((s: any) => (s.id === 'places_search' ? { id: s.id, status: 'running', message: 'coach · Sitra' } : { id: s.id, status: 'pending' }));
		[...leads.rows.keys()].slice(40).forEach(key => leads.rows.delete(key));
		google.mockClear();
		expect(await service.getJob(jobId, 'u1')).toMatchObject({ status: 'done', canResume: true, leadsCount: 40 });
		await service.resumeJob(jobId, 'u1');
		expect(await ended(jobId)).toMatchObject({ status: 'done', errorMessage: null, leadsCount: all });
		expect(google).toHaveBeenCalledTimes(questions - 2);
	});

	it('has one worker when it is stopped and continued while a page is on its way', async () => {
		let service: FitnessLeadsService;
		let id = '';
		const pages = byQuestion();
		const google = jest.fn(async (...args: any[]) => {
			if (google.mock.calls.length === 3) {
				await service.stopJob(id, 'u1');
				await Promise.all([service.resumeJob(id, 'u1'), service.resumeJob(id, 'u1')]);
				await new Promise(resolve => setTimeout(resolve, 30));
			}
			return pages(...args);
		});
		const all = setup(google);
		service = all.service;
		id = (await service.start('u1', { countryKey: 'bh', cities: ['Sitra', 'Saar'], categories: ['gym', 'coach'], maxPlaces: 5000, useOsm: false })).jobId;
		await new Promise(resolve => setTimeout(resolve, 150));
		const job = await all.ended(id);
		expect(job).toMatchObject({ status: 'done', stoppedByUser: false });
		expect(new Set([...all.leads.rows.values()].map(l => l.phone)).size).toBe(all.leads.rows.size);
		await expect(service.resumeJob(id, 'u2')).rejects.toThrow('Job not found');
	});

	it("cannot be stopped by someone else", async () => {
		const { service, ended } = setup(endless());
		const { jobId } = await service.start('u1', { countryKey: 'eg', cities: ['Cairo'], categories: ['gym'], maxPlaces: 20 });
		await expect(service.stopJob(jobId, 'u2')).rejects.toThrow('Job not found');
		await ended(jobId);
	});

	it('leaves nothing behind when it is deleted while running', async () => {
		const all = setup(endless());
		const { jobId } = await all.service.start('u1', { countryKey: 'eg', allCities: true, categories: ['gym'], maxPlaces: 3000 });
		await new Promise(resolve => setImmediate(resolve));
		await all.service.deleteJob(jobId, 'u1');
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(all.leads.rows.size).toBe(0);
	});

	it('ends at once when Google refuses the key, and says why', async () => {
		const google = jest.fn(async () => {
			throw new GooglePlacesError(403, 'API key expired');
		});
		const { service, ended } = setup(google as any);
		const { jobId } = await service.start('u1', { countryKey: 'eg', allCities: true, useOsm: false, categories: ['gym'], maxPlaces: 3000 });
		expect(await ended(jobId)).toMatchObject({ status: 'failed', errorMessage: 'Google Places: API key expired' });
		expect(google).toHaveBeenCalledTimes(1);
	});

	it('adds the email from the website to the saved business', async () => {
		const { service, leads, ended } = setup(jest.fn(async () => ({ places: [place(1, { websiteUri: 'https://gym.com' })], next: null })));
		const { jobId } = await service.start('u1', { countryKey: 'eg', cities: ['Tanta'], categories: ['gym'], maxPlaces: 20 });
		await ended(jobId);
		expect([...leads.rows.values()][0]).toMatchObject({ email: 'info@gym.com', city: 'Tanta', verificationStatus: 'Likely Valid' });
	});
});
