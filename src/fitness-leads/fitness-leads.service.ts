import {
	BadRequestException,
	Injectable,
	Logger,
	NotFoundException,
	ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import {
	FitnessLead,
	FitnessLeadsJob,
	FitnessLeadsJobStatus,
} from './entities/fitness-leads.entity';
import { StartFitnessLeadsJobDto, SuggestKeywordsDto } from './dto/fitness-leads.dto';
import {
	FITNESS_CATEGORIES,
	FITNESS_CITIES,
	FITNESS_CITY_COORDS,
	FITNESS_COUNTRIES,
	FitnessCountryKey,
} from './fitness-leads.config';
import { CITY_AREAS } from './fitness-cities';
import { FitnessLeadsCredentialsService } from './fitness-leads-credentials.service';
import { FitnessGooglePlacesService, GooglePlacesError } from './fitness-google-places.service';
import { FitnessOsmService } from './fitness-osm.service';
import { FitnessWebsiteEnrichService } from './fitness-website-enrich.service';
import { AiFreeService } from '../ai-free/ai-free.service';
import {
	classifyBusinessType,
	classifyEmailType,
	extractCityFromAddress,
	extractNeighborhood,
	extractWhatsAppFromPhone,
	getBestEmail,
	getVerificationStatus,
	sleep,
} from './fitness-leads.utils';
import { inParallel, MAX_PLACES_LIMIT, PAGES_PER_QUERY, PlaceCollector, searchPlan } from './lead-search';

@Injectable()
export class FitnessLeadsService {
	private readonly logger = new Logger(FitnessLeadsService.name);
	private readonly googleBackoffMs = 15_000;
	/** The one worker allowed to write each search: after stop and continue, the earlier one must leave. */
	private readonly workers = new Map<string, FitnessLeadsJob>();

	constructor(
		@InjectRepository(FitnessLeadsJob)
		private readonly jobRepo: Repository<FitnessLeadsJob>,
		@InjectRepository(FitnessLead)
		private readonly leadRepo: Repository<FitnessLead>,
		private readonly credentials: FitnessLeadsCredentialsService,
		private readonly places: FitnessGooglePlacesService,
		private readonly osm: FitnessOsmService,
		private readonly websiteEnrich: FitnessWebsiteEnrichService,
		private readonly aiFree: AiFreeService,
	) {}

	options() {
		return {
			countries: Object.entries(FITNESS_COUNTRIES).map(([key, value]) => ({
				key,
				...value,
				cities: FITNESS_CITIES[key as FitnessCountryKey],
				/** How many districts a city is searched by after the city itself. */
				areas: Object.fromEntries(FITNESS_CITIES[key as FitnessCountryKey].map(city => [city, CITY_AREAS[city]?.length || 0])),
			})),
			categories: FITNESS_CATEGORIES,
			defaults: {
				enrichWebsites: true,
				useOsm: true,
				maxPlaces: 40,
				pagesPerQuery: PAGES_PER_QUERY,
				maxPlacesLimit: MAX_PLACES_LIMIT,
			},
		};
	}

	async suggestKeywords(user: any, dto: SuggestKeywordsDto) {
		const intent = String(dto.intent || '').trim();
		if (intent.length < 3) {
			throw new BadRequestException('intent is required (min 3 characters)');
		}
		const isAr = String(dto.locale || 'en').toLowerCase().startsWith('ar');
		const countryKey = String(dto.countryKey || '').toLowerCase() as FitnessCountryKey;
		const country = FITNESS_COUNTRIES[countryKey];
		const countryLabel = country
			? isAr
				? country.nameAr
				: country.name
			: '';

		const system = isAr
			? `أنت مساعد كشّاف العملاء (Lead Scout) داخل So7baFit.
اقترح كلمات بحث قصيرة مناسبة لـ Google Places / OSM للعثور على أنشطة تجارية عامة.
أرجع JSON فقط بالشكل:
{"keywords":["..."],"rationale":"شرح قصير بالعربية بصيغة Markdown"}
القواعد:
- 6 إلى 12 كلمة/عبارة قصيرة (عربي أو إنجليزي حسب السياق).
- لا تقترح بيانات خاصة أو سرقة هويات.
- ركّز على أنواع الأعمال والمنافذ العامة.`
			: `You are Lead Scout inside So7baFit.
Suggest short search keywords suitable for Google Places / OSM to find public businesses.
Return JSON only in this shape:
{"keywords":["..."],"rationale":"short English Markdown explanation"}
Rules:
- 6 to 12 short keywords/phrases (match the user's language when useful).
- Do not suggest private-data scraping or identity theft.
- Focus on public business types and niches.`;

		const userPrompt = isAr
			? `النية: ${intent}\nالدولة: ${countryLabel || 'غير محددة'}\nأرجع JSON فقط.`
			: `Intent: ${intent}\nCountry: ${countryLabel || 'unspecified'}\nReturn JSON only.`;

		const result = await this.aiFree.chat(user, {
			messages: [
				{ role: 'system', content: system },
				{ role: 'user', content: userPrompt },
			],
			useProjectKnowledge: false,
			allowFallback: true,
		});

		const parsed = this.parseSuggestJson(result.reply);
		return {
			ok: true,
			keywords: parsed.keywords,
			rationale: parsed.rationale || result.reply,
			provider: result.provider,
			elapsedMs: result.elapsedMs,
		};
	}

	private parseSuggestJson(raw: string): { keywords: string[]; rationale: string } {
		const text = String(raw || '').trim();
		const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
		const candidate = fence?.[1]?.trim() || text;
		const brace = candidate.match(/\{[\s\S]*\}/);
		try {
			const obj = JSON.parse(brace?.[0] || candidate);
			const keywords = Array.isArray(obj?.keywords)
				? obj.keywords.map((k: any) => String(k || '').trim()).filter(Boolean).slice(0, 16)
				: [];
			return {
				keywords,
				rationale: String(obj?.rationale || '').trim(),
			};
		} catch {
			return { keywords: [], rationale: text };
		}
	}

	async start(userId: string, dto: StartFitnessLeadsJobDto) {
		const countryKey = String(dto.countryKey || '').toLowerCase() as FitnessCountryKey;
		if (!FITNESS_COUNTRIES[countryKey]) {
			throw new BadRequestException('Unsupported countryKey');
		}

		const apiKey = await this.googleKey();

		const known = FITNESS_CITIES[countryKey] || [];
		const cities = dto.allCities
			? known
			: dto.cities?.length > 0
				? [
						...new Set(
							dto.cities
								.map(c => String(c || '').trim())
								.filter(c => c.length >= 2 && c.length <= 80),
						),
					]
				: known.slice(0, 2);
		if (!cities.length) {
			throw new BadRequestException('At least one city is required');
		}

		const categories =
			dto.categories?.length > 0
				? [
						...new Set(
							dto.categories
								.map(c => String(c || '').trim())
								.filter(c => c.length >= 2 && c.length <= 80),
						),
					]
				: FITNESS_CATEGORIES.filter(c => !/[ء-ي]/.test(c)).slice(0, 5);
		if (!categories.length) {
			throw new BadRequestException('At least one keyword/category is required');
		}

		const steps = [
			{ id: 'places_search', labelEn: 'Google Places search', labelAr: 'بحث Google Places', status: 'pending' },
			{ id: 'osm_search', labelEn: 'OpenStreetMap directory', labelAr: 'دليل OpenStreetMap', status: 'pending' },
			{ id: 'enrich_websites', labelEn: 'Enrich websites / emails', labelAr: 'إثراء المواقع والإيميلات', status: 'pending' },
			{ id: 'save', labelEn: 'Save merged leads', labelAr: 'حفظ النتائج المدمجة', status: 'pending' },
		];

		const job = this.jobRepo.create({
			id: randomUUID(),
			status: FitnessLeadsJobStatus.QUEUED,
			userId: userId || null,
			countryKey,
			cities,
			allCities: Boolean(dto.allCities),
			categories,
			enrichWebsites: dto.enrichWebsites !== false,
			useOsm: dto.useOsm !== false,
			maxPlaces: dto.maxPlaces || 40,
			progressPercent: 0,
			currentStep: steps[0].id,
			steps,
			leadsCount: 0,
			googleRequests: 0,
		});
		await this.jobRepo.save(job);

		this.launch(job.id, apiKey);
		return this.toClient(job, []);
	}

	private async googleKey() {
		const apiKey = await this.credentials.resolveApiKey('google_places');
		if (!apiKey) {
			throw new ServiceUnavailableException(
				'Google Places API key is required. Save it from Lead Scout → Manage API keys.',
			);
		}
		return apiKey;
	}

	private launch(jobId: string, apiKey: string) {
		setImmediate(() => {
			this.runJob(jobId, apiKey).catch(err =>
				this.logger.error(`Fitness leads job ${jobId} failed: ${err?.message || err}`),
			);
		});
	}

	/** With `since`, only the leads added or changed after that moment, so following a search of thousands stays light. */
	async getJob(jobId: string, userId?: string, since?: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job) throw new NotFoundException('Job not found');
		if (userId && job.userId && job.userId !== userId) throw new NotFoundException('Job not found');

		// Job process died / hung during enrich — recover so UI does not spin forever.
		if (
			[FitnessLeadsJobStatus.QUEUED, FitnessLeadsJobStatus.RUNNING].includes(job.status) &&
			this.isJobStale(job)
		) {
			const savedCount = await this.leadRepo.count({ where: { jobId } });
			if (savedCount > 0) {
				this.logger.warn(`Auto-finalizing stale job ${jobId} with ${savedCount} leads`);
				return this.finalizeJob(jobId, userId);
			}
			job.status = FitnessLeadsJobStatus.FAILED;
			job.errorMessage =
				job.errorMessage ||
				'The search was interrupted before it found anything. Start it again.';
			job.finishedAt = new Date();
			await this.jobRepo.save(job);
		}

		const from = since ? new Date(since) : null;
		if (from && Number.isNaN(from.getTime())) throw new BadRequestException('Invalid since');
		const leads = await this.leadRepo.find({
			where: { jobId, ...(from ? { updatedAt: MoreThanOrEqual(from) } : {}) },
			order: { createdAt: 'DESC' },
		});
		return this.toClient(job, leads);
	}

	private isJobStale(job: FitnessLeadsJob) {
		const updated = job.updatedAt ? new Date(job.updatedAt).getTime() : 0;
		if (!updated) return false;
		// A running search writes at least every 45 seconds.
		return Date.now() - updated > 180_000;
	}

	async listLeads(userId: string, jobId?: string) {
		const where: any = {};
		if (jobId) where.jobId = jobId;
		if (userId) where.userId = userId;
		const leads = await this.leadRepo.find({
			where,
			order: { createdAt: 'DESC' },
			take: 500,
		});
		return { total: leads.length, items: leads.map(l => this.mapLead(l)) };
	}

	async listJobs(userId: string) {
		const where: any = {};
		if (userId) where.userId = userId;
		const jobs = await this.jobRepo.find({
			where,
			order: { createdAt: 'DESC' },
			take: 80,
		});
		const items = jobs
			.map(job => ({
				jobId: job.id,
				status: job.status,
				countryKey: job.countryKey,
				cities: job.cities || [],
				allCities: job.allCities,
				categories: job.categories || [],
				leadsCount: job.leadsCount || 0,
				progressPercent: job.progressPercent || 0,
				isFavorite: Boolean(job.isFavorite),
				errorMessage: job.errorMessage,
				createdAt: job.createdAt,
				finishedAt: job.finishedAt,
			}))
			.sort((a, b) => {
				if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
				return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
			});
		return {
			total: items.length,
			items,
		};
	}

	async setJobFavorite(jobId: string, userId: string | undefined, isFavorite: boolean) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job) throw new NotFoundException('Job not found');
		if (userId && job.userId && job.userId !== userId) {
			throw new NotFoundException('Job not found');
		}
		job.isFavorite = Boolean(isFavorite);
		await this.jobRepo.update({ id: jobId }, { isFavorite: job.isFavorite });
		return { jobId: job.id, isFavorite: job.isFavorite };
	}

	async deleteJob(jobId: string, userId?: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job) throw new NotFoundException('Job not found');
		if (userId && job.userId && job.userId !== userId) {
			throw new NotFoundException('Job not found');
		}
		await this.jobRepo.delete({ id: jobId });
		await this.leadRepo.delete({ jobId });
		return { ok: true, jobId };
	}

	/** Ends a running search and keeps what it found. The worker notices on its next write and leaves. */
	async stopJob(jobId: string, userId?: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job || (userId && job.userId && job.userId !== userId)) throw new NotFoundException('Job not found');
		if ([FitnessLeadsJobStatus.QUEUED, FitnessLeadsJobStatus.RUNNING].includes(job.status)) {
			await this.closeJob(job, { stoppedByUser: true, errorMessage: null });
		}
		return this.getJob(jobId, userId);
	}

	/** Goes on with a search that was stopped or interrupted, from the place it reached, keeping what it found. */
	async resumeJob(jobId: string, userId?: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job || (userId && job.userId && job.userId !== userId)) throw new NotFoundException('Job not found');
		if (this.canResume(job)) {
			const apiKey = await this.googleKey();
			// Matching the status makes a second click do nothing.
			const { affected } = await this.jobRepo.update(
				{ id: jobId, status: job.status },
				{
					status: FitnessLeadsJobStatus.QUEUED,
					stoppedByUser: false,
					errorMessage: null,
					finishedAt: null,
					progressPercent: 0,
					currentStep: 'places_search',
				},
			);
			if (affected) this.launch(jobId, apiKey);
		}
		return this.getJob(jobId, userId);
	}

	/** It ended before covering everything it was asked for. */
	private canResume(job: FitnessLeadsJob) {
		return (
			job.status === FitnessLeadsJobStatus.FAILED ||
			(job.status === FitnessLeadsJobStatus.DONE && Boolean(job.stoppedByUser || job.errorMessage))
		);
	}

	/** Keeps the results of a search that failed or was interrupted. */
	async finalizeJob(jobId: string, userId?: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job || (userId && job.userId && job.userId !== userId)) throw new NotFoundException('Job not found');
		if (!(await this.leadRepo.count({ where: { jobId } }))) {
			throw new BadRequestException('No leads to finalize for this job');
		}
		await this.closeJob(job, {
			errorMessage: job.errorMessage || 'Finalized with partial results after an interruption.',
		});
		return this.getJob(jobId, userId);
	}

	private async closeJob(job: FitnessLeadsJob, patch: Partial<FitnessLeadsJob>) {
		const finishedAt = new Date();
		await this.jobRepo.update(
			{ id: job.id },
			{
				...patch,
				status: FitnessLeadsJobStatus.DONE,
				progressPercent: 100,
				currentStep: 'done',
				finishedAt,
				leadsCount: await this.leadRepo.count({ where: { jobId: job.id } }),
				steps: (job.steps || []).map((step: any) =>
					['done', 'skipped'].includes(step.status)
						? step
						: { ...step, status: step.status === 'running' ? 'done' : 'skipped', finishedAt: finishedAt.toISOString() },
				) as any,
			},
		);
	}

	/**
	 * Searches, saving each business the moment it is found, then visits the websites.
	 * Every write goes through `persist`, which only touches a search that is still running: once the
	 * user stops or deletes it, the next write says so and the worker leaves.
	 */
	private async runJob(jobId: string, apiKey: string) {
		const job = await this.jobRepo.findOne({ where: { id: jobId } });
		if (!job) return;
		this.workers.set(jobId, job);
		try {
			await this.work(job, apiKey);
		} finally {
			if (this.workers.get(jobId) === job) this.workers.delete(jobId);
		}
	}

	private async work(job: FitnessLeadsJob, apiKey: string) {
		const jobId = job.id;
		job.status = FitnessLeadsJobStatus.RUNNING;
		await this.jobRepo.update({ id: jobId, status: FitnessLeadsJobStatus.QUEUED }, { status: job.status });

		// A slow directory must not look like a dead search.
		const heartbeat = setInterval(() => {
			this.persist(job).catch(() => undefined);
		}, 45_000);
		const found = new PlaceCollector(job.maxPlaces);
		// Empty for a new search; a continued one starts with what it already has.
		const saved = await this.leadRepo.find({ where: { jobId } });
		found.remember(saved);
		const withSites = this.notVisited(job, saved);
		const from = this.reached(job);
		const osmBefore = job.steps.find((step: any) => step.id === 'osm_search');
		job.leadsCount = found.count;
		let problem: string | null = null;

		try {
			this.mark(job, 'places_search', 'running');
			if (!(await this.persist(job))) return;
			const google = await this.searchGoogle(job, apiKey, found, withSites, from);
			if (google === 'stopped') return;
			problem = google.problem;
			this.mark(job, 'places_search', problem && !found.count ? 'failed' : 'done', String(found.count));

			// Only a finished directory search leaves its count behind.
			if (osmBefore?.status === 'done' && osmBefore.message) {
				this.mark(job, 'osm_search', 'done', osmBefore.message);
			} else if (job.useOsm && !found.full) {
				this.mark(job, 'osm_search', 'running');
				job.progressPercent = 70;
				if (!(await this.persist(job))) return;
				if (!(await this.searchOsm(job, found, withSites))) return;
				this.mark(job, 'osm_search', 'done', String(found.count));
			} else {
				this.mark(job, 'osm_search', 'skipped');
			}

			if (job.enrichWebsites && withSites.length) {
				this.mark(job, 'enrich_websites', 'running');
				if (!(await this.persist(job))) return;
				let visited = 0;
				const finished = await inParallel(withSites, 5, async lead => {
					await this.enrichLead(lead);
					visited += 1;
					job.progressPercent = 75 + Math.round((visited / withSites.length) * 23);
					this.mark(job, 'enrich_websites', 'running', `${visited} / ${withSites.length}`);
					return this.persist(job);
				});
				if (!finished) return;
				this.mark(job, 'enrich_websites', 'done', String(visited));
			} else {
				this.mark(job, 'enrich_websites', 'skipped');
			}
			this.mark(job, 'save', 'done');
		} catch (error: any) {
			this.logger.error(`Fitness leads job ${jobId} failed: ${error?.message || error}`);
			problem = error?.message || 'Job failed';
		} finally {
			clearInterval(heartbeat);
			await this.settle(jobId);
		}

		job.leadsCount = await this.leadRepo.count({ where: { jobId } });
		job.errorMessage = problem;
		job.finishedAt = new Date();
		job.progressPercent = 100;
		job.currentStep = 'done';
		await this.persist(job, problem && !job.leadsCount ? FitnessLeadsJobStatus.FAILED : FitnessLeadsJobStatus.DONE);
	}

	/** The first question not fully asked yet. Searches from before `next` was kept are found by the question they were on. */
	private reached(job: FitnessLeadsJob) {
		const step = job.steps.find((s: any) => s.id === 'places_search');
		if (Number.isInteger(step?.next)) return step.next as number;
		const plan = searchPlan(job.categories, job.cities);
		return Math.max(0, plan.findIndex(s => `${s.keyword} · ${s.place}` === step?.message));
	}

	private setNext(job: FitnessLeadsJob, next: number) {
		job.steps = job.steps.map((step: any) => (step.id === 'places_search' ? { ...step, next } : step));
	}

	/** Saved businesses whose website still has to be visited. A visit always updates the row. */
	private notVisited(job: FitnessLeadsJob, saved: FitnessLead[]) {
		const started = Boolean(job.steps.find((step: any) => step.id === 'enrich_websites')?.message);
		return saved.filter(lead => lead.website && (!started || +new Date(lead.updatedAt) <= +new Date(lead.createdAt)));
	}

	private async searchGoogle(
		job: FitnessLeadsJob,
		apiKey: string,
		found: PlaceCollector,
		withSites: FitnessLead[],
		from: number,
	): Promise<'stopped' | { problem: string | null }> {
		const country = FITNESS_COUNTRIES[job.countryKey as FitnessCountryKey];
		const plan = searchPlan(job.categories, job.cities);
		let failuresInARow = 0;
		let firstFailure = from;
		job.progressPercent = Math.round(Math.min(1, Math.max(from / plan.length, found.count / found.limit)) * 70);
		this.setNext(job, from);

		for (const [index, step] of plan.entries()) {
			if (index < from) continue;
			if (found.full) break;
			let pageToken: string | null = null;
			for (let page = 0; page < PAGES_PER_QUERY && !found.full; page++) {
				let result: Awaited<ReturnType<FitnessGooglePlacesService['textSearchPage']>>;
				try {
					job.googleRequests += 1;
					result = await this.askGoogle(apiKey, `${step.keyword} in ${step.place}, ${country.name}`, country.code, pageToken);
					failuresInARow = 0;
				} catch (error: any) {
					if (!failuresInARow) firstFailure = index;
					failuresInARow += 1;
					this.logger.warn(`Google search failed [${step.keyword} / ${step.place}]: ${error?.message || error}`);
					// A refused key or a spent quota will refuse every next question too.
					if ([401, 403, 429].includes(error?.status) || failuresInARow >= 5) {
						this.setNext(job, firstFailure);
						return { problem: `Google Places: ${error?.message || 'request failed'}` };
					}
					break;
				}
				if (this.workers.get(job.id) !== job) return 'stopped';
				const fresh = found.take(result.places);
				await this.savePlaces(job, fresh, step.city, withSites);
				job.leadsCount = found.count;
				job.progressPercent = Math.max(
					job.progressPercent,
					Math.round(Math.max((index + 1) / plan.length, found.count / found.limit) * 70),
				);
				this.setNext(job, index);
				this.mark(job, 'places_search', 'running', `${step.keyword} · ${step.place}`);
				if (!(await this.persist(job))) return 'stopped';
				pageToken = result.next;
				// A page with nothing new means the next one is not worth paying for.
				if (!pageToken || !fresh.length) break;
				await sleep(200);
			}
			if (found.full) break;
			await sleep(200);
		}
		if (!found.full) this.setNext(job, plan.length);
		return { problem: null };
	}

	/** Waits and asks again when Google says "too fast". */
	private async askGoogle(apiKey: string, query: string, code: string, pageToken: string | null) {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.places.textSearchPage(apiKey, query, code, pageToken);
			} catch (error) {
				if (!(error instanceof GooglePlacesError) || error.status !== 429 || attempt >= 2) throw error;
				await sleep(this.googleBackoffMs * (attempt + 1));
			}
		}
	}

	/** False when the search was stopped meanwhile. */
	private async searchOsm(job: FitnessLeadsJob, found: PlaceCollector, withSites: FitnessLead[]) {
		const country = job.countryKey as FitnessCountryKey;
		const add = async (places: any[], city: string) => {
			if (this.workers.get(job.id) !== job) return false;
			await this.savePlaces(job, found.take(places), city, withSites);
			job.leadsCount = found.count;
			return this.persist(job);
		};
		if (job.allCities) {
			return add(await this.osm.searchCountry(FITNESS_COUNTRIES[country].code), '');
		}
		for (const city of job.cities) {
			const coords = FITNESS_CITY_COORDS[country]?.[city];
			if (!coords || found.full) continue;
			if (!(await add(await this.osm.search(coords.lat, coords.lng, city), city))) return false;
			await sleep(700);
		}
		return true;
	}

	private async savePlaces(job: FitnessLeadsJob, places: any[], city: string, withSites: FitnessLead[]) {
		if (!places.length) return;
		const saved = await this.leadRepo.save(places.map(place => this.leadFromPlace(job, place, city)));
		withSites.push(...saved.filter(lead => lead.website));
	}

	/** Writes the progress, unless the search is no longer running; then it returns false. */
	private async persist(job: FitnessLeadsJob, status = FitnessLeadsJobStatus.RUNNING) {
		if (this.workers.get(job.id) !== job) return false;
		const { affected } = await this.jobRepo.update(
			{ id: job.id, status: FitnessLeadsJobStatus.RUNNING },
			{
				status,
				progressPercent: job.progressPercent,
				currentStep: job.currentStep,
				steps: job.steps as any,
				leadsCount: job.leadsCount,
				googleRequests: job.googleRequests,
				errorMessage: job.errorMessage,
				finishedAt: job.finishedAt,
			},
		);
		return affected > 0;
	}

	/** A page that was on its way when the search was stopped or deleted still landed: count it, or clear it. */
	private async settle(jobId: string) {
		const leadsCount = await this.leadRepo.count({ where: { jobId } });
		const { affected } = await this.jobRepo.update({ id: jobId }, { leadsCount });
		if (!affected) await this.leadRepo.delete({ jobId });
	}

	private leadFromPlace(job: FitnessLeadsJob, place: any, searchedCity: string) {
		const country = FITNESS_COUNTRIES[job.countryKey as FitnessCountryKey];
		const phone = place.internationalPhoneNumber || place.nationalPhoneNumber || '';
		const social = place._osmSocial || {};
		const address = String(place.formattedAddress || place.shortFormattedAddress || '').trim();
		const city = extractCityFromAddress(address, FITNESS_CITIES[job.countryKey as FitnessCountryKey], place._city || searchedCity);
		const neighborhood = extractNeighborhood(place, city);
		const fit = (value: string | null | undefined, max: number) => (value ? String(value).slice(0, max) : null);
		return this.leadRepo.create({
			jobId: job.id,
			userId: job.userId,
			businessName: fit(place.displayName?.text, 512) || 'Unknown',
			businessType: classifyBusinessType(place.displayName?.text),
			country: country.name,
			city: fit(city, 128),
			neighborhood: fit(neighborhood, 256),
			address: fit(address, 1024),
			website: fit(place.websiteUri, 1024),
			sourceUrl: fit(place.googleMapsUri, 1024),
			linkedinUrl: fit(social.linkedin, 512),
			instagramUrl: fit(social.instagram, 512),
			facebookUrl: fit(social.facebook, 512),
			twitterUrl: fit(social.twitter, 512),
			youtubeUrl: fit(social.youtube, 512),
			whatsappUrl: fit(social.whatsapp || extractWhatsAppFromPhone(phone), 512),
			verificationStatus: 'No Email Found',
			notes: [neighborhood && `Area: ${neighborhood}`, place._source && `Found via: ${place._source}`].filter(Boolean).join(' | ') || null,
			phone: fit(phone, 64),
			foundVia: place._source || null,
		});
	}

	/** Adds the email and social accounts from the business's own website. A site that fails changes nothing. */
	private async enrichLead(lead: FitnessLead) {
		try {
			const { emails, social, sourceUrl, verification, emailSource } = await this.websiteEnrich.enrichFromWebsite(lead.website, lead.phone);
			const email = getBestEmail(emails);
			const patch: Partial<FitnessLead> = {
				linkedinUrl: lead.linkedinUrl || social.linkedin || null,
				instagramUrl: lead.instagramUrl || social.instagram || null,
				facebookUrl: lead.facebookUrl || social.facebook || null,
				twitterUrl: lead.twitterUrl || social.twitter || null,
				tiktokUrl: lead.tiktokUrl || social.tiktok || null,
				youtubeUrl: lead.youtubeUrl || social.youtube || null,
				whatsappUrl: social.whatsapp || lead.whatsappUrl || null,
			};
			if (email) {
				patch.email = email;
				patch.emailType = classifyEmailType(email);
				patch.verificationStatus = verification || getVerificationStatus(email, Boolean(sourceUrl));
				patch.notes = [emailSource && `Email source: ${emailSource}`, lead.notes].filter(Boolean).join(' | ') || null;
			}
			if (sourceUrl) patch.sourceUrl = sourceUrl;
			await this.leadRepo.update({ id: lead.id }, patch);
		} catch (error: any) {
			this.logger.warn(`Website visit failed for ${lead.website}: ${error?.message || error}`);
		}
	}

	private mark(job: FitnessLeadsJob, id: string, status: string, message?: string) {
		const ended = ['done', 'failed', 'skipped'].includes(status);
		job.steps = job.steps.map((step: any) =>
			step.id === id
				? { ...step, status, message: message || null, finishedAt: ended ? new Date().toISOString() : null }
				: step,
		);
		job.currentStep = id;
	}

	private toClient(job: FitnessLeadsJob, leads: FitnessLead[]) {
		return {
			jobId: job.id,
			status: job.status,
			progressPercent: job.progressPercent,
			currentStep: job.currentStep,
			steps: job.steps,
			countryKey: job.countryKey,
			cities: job.cities,
			allCities: job.allCities,
			categories: job.categories,
			maxPlaces: job.maxPlaces,
			googleRequests: job.googleRequests,
			stoppedByUser: job.stoppedByUser,
			canResume: this.canResume(job),
			leadsCount: job.leadsCount || leads.length,
			errorMessage: job.errorMessage,
			userId: job.userId,
			leads: leads.map(l => this.mapLead(l)),
			createdAt: job.createdAt,
			updatedAt: job.updatedAt,
			finishedAt: job.finishedAt,
		};
	}

	private mapLead(l: FitnessLead) {
		return {
			id: l.id,
			businessName: l.businessName,
			businessType: l.businessType,
			email: l.email,
			country: l.country,
			city: l.city,
			neighborhood: l.neighborhood,
			address: l.address,
			website: l.website,
			sourceUrl: l.sourceUrl,
			linkedinUrl: l.linkedinUrl,
			instagramUrl: l.instagramUrl,
			facebookUrl: l.facebookUrl,
			twitterUrl: l.twitterUrl,
			tiktokUrl: l.tiktokUrl,
			youtubeUrl: l.youtubeUrl,
			whatsappUrl: l.whatsappUrl,
			emailType: l.emailType,
			verificationStatus: l.verificationStatus,
			notes: l.notes,
			phone: l.phone,
			foundVia: l.foundVia,
			createdAt: l.createdAt,
			updatedAt: l.updatedAt,
		};
	}
}
