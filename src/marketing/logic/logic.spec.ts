import { canMove, checkContent } from './content-check';
import { diagnose } from './diagnose';
import { adSetCapacity, rates, sumMetrics, unitEconomics } from './economics';
import { approvalProblem, checkSpend, editProblem, monthEnd, payloadHash, todayIn } from './guard';
import { mergeSettings, readSettingsPatch } from './settings';
import { dedupeEvents, normalizePhone, websiteEvent, whatsappPurchaseEvent, withUtm } from './tracking';

const settings = mergeSettings({ dailyCapMinor: 50_000, monthlyCapMinor: 1_000_000 });
const next = { id: 'c1', name: 'New', dailyMinor: 20_000 };
const spend = (over: any = {}) => checkSpend({ settings, accountCurrency: 'EGP', today: '2026-12-21', active: [], next, spentThisMonthMinor: 0, ...over });
const codes = (result: any) => result.problems.map((p: any) => p.code);

describe('economics', () => {
	it('turns price and cost into a maximum cost per sale', () => {
		expect(unitEconomics(100_000, 60_000, 50)).toEqual({ profitMinor: 40_000, marginPct: 40, maxCpaMinor: 20_000, breakEvenRoas: 2.5 });
	});
	it('never allows ad cost on a losing product and rejects nonsense', () => {
		expect(unitEconomics(50_000, 60_000, 50)).toMatchObject({ profitMinor: -10_000, maxCpaMinor: 0, breakEvenRoas: null });
		expect(unitEconomics(0, 10, 50)).toBeNull();
		expect(unitEconomics(NaN, 10, 50)).toBeNull();
	});
	it('says honestly when the budget cannot feed one ad set', () => {
		expect(adSetCapacity(70_000, 10_000)).toMatchObject({ raw: 0.14, maxAdSets: 1, tooSmall: true, weeklyNeededMinor: 500_000 });
		expect(adSetCapacity(1_100_000, 10_000)).toMatchObject({ maxAdSets: 2, tooSmall: false });
		expect(adSetCapacity(70_000, 0)).toBeNull();
	});
	it('returns null instead of Infinity or a fake zero', () => {
		const r = rates(sumMetrics([]), 100);
		expect(Object.values(r).every(v => v === null)).toBe(true);
	});
	it('adds days and computes the rates', () => {
		const t = sumMetrics([
			{ day: '2026-12-01', spend_minor: '10000', impressions: 1000, clicks: 20, landing_views: 15, purchases: 1, revenue_minor: 50000 },
			{ day: '2026-12-02', spend_minor: 10000, impressions: 1000, clicks: 20, landing_views: 15, purchases: 1, revenue_minor: 50000 },
		]);
		expect(rates(t, 20_000)).toMatchObject({ ctrPct: 2, cpcMinor: 500, cpaMinor: 10_000, roas: 5, profitMinor: 20_000 });
		expect(t.days).toBe(2);
	});
});

describe('spend rules', () => {
	it('allows a budget inside both caps and reports the worst day', () => {
		const r = spend();
		expect(r.ok).toBe(true);
		expect(r.maxDayMinor).toBe(25_000);
		expect(r.maxMonthMinor).toBe(20_000 * 11 + 5_000);
	});
	it('refuses when a cap is missing', () => {
		expect(codes(spend({ settings: mergeSettings({}) }))).toEqual(['no_daily_cap', 'no_monthly_cap']);
	});
	it('counts every running campaign, not only the new one', () => {
		expect(codes(spend({ active: [{ id: 'x', name: 'Other', dailyMinor: 25_000 }] }))).toContain('over_daily_cap');
	});
	it('refuses above the cap even by one unit of overspend', () => {
		expect(spend({ next: { ...next, dailyMinor: 40_000 } }).ok).toBe(true);
		expect(codes(spend({ next: { ...next, dailyMinor: 40_001 } }))).toEqual(['over_daily_cap']);
	});
	it('refuses when the month would pass its cap', () => {
		expect(codes(spend({ spentThisMonthMinor: 900_000 }))).toEqual(['over_monthly_cap']);
	});
	it('refuses unknown spend, unknown budgets, other currencies and ended campaigns', () => {
		expect(codes(spend({ spentThisMonthMinor: null }))).toContain('spend_unknown');
		expect(codes(spend({ active: [{ id: 'x', name: 'Lifetime', dailyMinor: null }] }))).toContain('unknown_budget');
		expect(codes(spend({ accountCurrency: 'USD' }))).toContain('currency_mismatch');
		expect(codes(spend({ accountCurrency: 'JPY' }))).toContain('currency_unsupported');
		expect(codes(spend({ next: { ...next, endsOn: '2026-12-20' } }))).toContain('ended');
		for (const dailyMinor of [0, -5, 1.5, NaN, null]) expect(codes(spend({ next: { ...next, dailyMinor } }))).toContain('bad_budget');
	});
	it('replaces the old budget of the same campaign on a raise', () => {
		expect(spend({ active: [{ id: 'c1', name: 'New', dailyMinor: 20_000 }], next: { ...next, dailyMinor: 24_000 } }).dailyMinor).toBe(24_000);
	});
	it('uses the account time zone and real month ends', () => {
		expect(todayIn('Africa/Cairo', new Date('2026-12-31T23:30:00Z'))).toBe('2027-01-01');
		expect(monthEnd('2028-02-10')).toBe('2028-02-29');
	});
});

describe('approvals', () => {
	const payload = { campaignId: 'c1', dailyMinor: 20_000, account: 'act_1' };
	const approval = { status: 'pending', expires_at: new Date(Date.now() + 60_000), payload_hash: payloadHash(payload) };
	it('accepts the exact payload whatever the key order', () => {
		expect(approvalProblem(approval, { account: 'act_1', dailyMinor: 20_000, campaignId: 'c1' })).toBeNull();
	});
	it('rejects a changed budget, a used, an expired or a missing approval', () => {
		expect(approvalProblem(approval, { ...payload, dailyMinor: 20_001 })).toMatch('اتغيرت');
		expect(approvalProblem({ ...approval, status: 'executed' }, payload)).toMatch('اتستخدمت');
		expect(approvalProblem({ ...approval, expires_at: new Date(0) }, payload)).toMatch('خلص');
		expect(approvalProblem(null, payload)).toMatch('مفيش');
	});
	it('limits raises and always allows cuts', () => {
		const old = new Date(Date.now() - 30 * 86_400_000);
		const edit = (newDailyMinor: number, launchedAt: any = old) => editProblem({ launchedAt, oldDailyMinor: 10_000, newDailyMinor, settings });
		expect(edit(12_000)).toBeNull();
		expect(edit(12_001)).toMatch('أقصى زيادة');
		expect(edit(11_000, new Date())).toMatch('التعلم');
		expect(edit(11_000, null)).toMatch('التعلم');
		expect(edit(5_000, new Date())).toBeNull();
	});
	it('rejects bad settings by name', () => {
		expect(readSettingsPatch({ dailyCapMinor: -1, currency: 'JPY', lowCtrPct: 2, hack: 1, monthlyCapMinor: null })).toEqual({ patch: { lowCtrPct: 2, monthlyCapMinor: null }, rejected: ['dailyCapMinor', 'currency', 'hack'] });
	});
});

describe('diagnosis order', () => {
	const totals = { spendMinor: 100_000, impressions: 20_000, clicks: 400, landingViews: 350, leads: 0, purchases: 12, revenueMinor: 1_200_000, days: 8 };
	const run = (over: any = {}, t: any = {}) => diagnose({ totals: { ...totals, ...t }, settings, today: '2026-12-21', profitPerSaleMinor: 40_000, maxCpaMinor: 20_000, currency: 'EGP', trackingWorks: true, saleHappensOn: 'site', ...over });
	it('checks measurement before anything else', () => {
		expect(run({ trackingWorks: false }, { clicks: 30, days: 1, impressions: 100 }).code).toBe('tracking_broken');
	});
	it('waits on little data with a review date', () => {
		expect(run({}, { days: 2 })).toMatchObject({ code: 'wait_data', action: 'wait', confidence: 'low', reviewOn: '2026-12-23' });
		expect(run({}, { spendMinor: 0, impressions: 0, clicks: 0, landingViews: 0, purchases: 0, days: 0 }).code).toBe('no_data');
	});
	it('goes clicks → page → closing', () => {
		expect(run({}, { impressions: 80_000, landingViews: 10 }).code).toBe('low_ctr');
		expect(run({}, { landingViews: 100 }).code).toBe('slow_page');
		expect(run({}, { purchases: 1 }).code).toBe('page_not_selling');
		expect(run({ maxCpaMinor: 5_000 }).code).toBe('cpa_high');
		expect(run({ maxCpaMinor: 5_000, inLearning: true }).action).toBe('wait');
	});
	it('looks at replies before closing for chat sales', () => {
		expect(run({ saleHappensOn: 'chat', avgReplyMinutes: 300 }, { leads: 40, purchases: 0 }).code).toBe('slow_reply');
		expect(run({ saleHappensOn: 'chat', avgReplyMinutes: 5 }, { leads: 40, purchases: 0 }).code).toBe('not_closing');
	});
	it('offers a raise only for a proven winner', () => {
		expect(run().code).toBe('can_raise');
		expect(run({ inLearning: true }).code).toBe('keep');
		expect(run({}, { purchases: 9 }).code).toBe('keep');
	});
});

describe('tracking', () => {
	it('normalises phones the way Meta expects', () => {
		expect(normalizePhone('010 1234 5678')).toBe('201012345678');
		expect(normalizePhone('+966 50 123 4567')).toBe('966501234567');
		expect(normalizePhone('00201012345678')).toBe('201012345678');
		expect(normalizePhone('٠١٠١٢٣٤٥٦٧٨')).toBe('201012345678');
		expect(normalizePhone('12')).toBeNull();
	});
	it('hashes identity and sends none of it without consent', () => {
		const input = { eventName: 'Purchase', eventId: 'e1', email: ' A@B.com ', phone: '01012345678', fbp: 'fb.1', ip: '1.1.1.1', valueMinor: 12_345, currency: 'EGP' };
		const event = websiteEvent({ ...input, consent: true });
		expect(event.user_data.em[0]).toBe('fb98d44ad7501a959f3f4f4a3f004fe2d9e581ea6207e218c4b02c08a4d75adf');
		expect(event.user_data.fbp).toBe('fb.1');
		expect(event.custom_data).toEqual({ value: 123.45, currency: 'EGP' });
		expect(JSON.stringify(event)).not.toContain('01012345678');
		expect(websiteEvent({ ...input, consent: false }).user_data).toEqual({});
	});
	it('builds the WhatsApp purchase event', () => {
		expect(whatsappPurchaseEvent({ ctwaClid: 'c', wabaId: 'w', valueMinor: 100, currency: 'EGP', eventId: 'x' })).toMatchObject({ action_source: 'business_messaging', messaging_channel: 'whatsapp' });
	});
	it('counts browser and server copies once within 48 hours', () => {
		const at = (h: number) => new Date(h * 3_600_000);
		const e = (event_id: string, h: number) => ({ event_name: 'Lead', event_id, created_at: at(h) });
		expect(dedupeEvents([e('1', 0), e('1', 1), e('2', 1), e('1', 60)])).toHaveLength(3);
	});
	it('tags links without breaking them', () => {
		expect(withUtm('https://a.com/p?x=1&utm_source=old', { source: 'meta', medium: 'paid', campaign: 'My Launch!' })).toBe('https://a.com/p?x=1&utm_source=old&utm_medium=paid&utm_campaign=my-launch');
		expect(() => withUtm('javascript:alert(1)', { source: 'a', medium: 'b', campaign: 'c' })).toThrow();
	});
});

describe('content', () => {
	const levels = (body: string, meta: any = { cta: 'كلمنا' }) => checkContent({ kind: 'ad_copy', title: 't', body, meta }).map(c => `${c.level}:${c.code}`);
	it('blocks false promises, fake reviews and empty places', () => {
		expect(levels('نتائج مضمونة في أسبوع')).toEqual(['block:guarantee']);
		expect(levels('عميلتنا سارة قالت تحفة')).toEqual(['block:fake_review']);
		expect(levels('كلمنا على [رقم الواتساب]')).toEqual(['block:placeholder']);
		expect(levels(' ')).toEqual(['block:empty']);
	});
	it('passes plain copy and follows the status order', () => {
		expect(levels('وجبات بيتي بتوصلك كل يوم.')).toEqual([]);
		expect(canMove('draft', 'approved')).toBe(false);
		expect(canMove('review', 'approved')).toBe(true);
		expect(canMove('draft', 'published')).toBe(false);
	});
});
